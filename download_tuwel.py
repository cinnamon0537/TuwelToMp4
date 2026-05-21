#!/usr/bin/env python3
import argparse
import getpass
import html
import re
import sys
from pathlib import Path
from urllib.parse import urljoin, urlparse

import requests


START_URL = "https://tuwel.tuwien.ac.at/auth/saml2/login.php?wants&idp=7bdd808f9f4da82bfe7992e779794b9a&passive=off"
TARGET_URL = "https://tuwel.tuwien.ac.at/mod/opencast/view.php?id=2901870"


def read_credentials(path: Path):
    text = path.read_text(encoding="utf-8")
    user = re.search(r'username:\s*"([^"]+)"', text)
    pwd = re.search(r'password:\s*"([^"]+)"', text)
    if not user or not pwd:
        raise SystemExit(f"Could not parse credentials from {path}")
    return user.group(1), pwd.group(1)


def parse_form_inputs(form_html: str):
    values = {}
    for m in re.finditer(r'<input[^>]*name="([^"]+)"[^>]*>', form_html, re.I):
        name = html.unescape(m.group(1))
        tag = m.group(0)
        value_m = re.search(r'value="([^"]*)"', tag, re.I)
        values[name] = html.unescape(value_m.group(1)) if value_m else ""
    return values


def find_first_form(html_text: str):
    m = re.search(r'(<form\b.*?</form>)', html_text, re.I | re.S)
    return m.group(1) if m else None


def find_form_with_fields(html_text: str, fields: tuple[str, ...]):
    for m in re.finditer(r'(<form\b.*?</form>)', html_text, re.I | re.S):
        form_html = m.group(1)
        lower = form_html.lower()
        if all(field.lower() in lower for field in fields):
            return form_html
    return None


def form_action(form_html: str, base_url: str):
    m = re.search(r'<form[^>]*action="([^"]+)"', form_html, re.I)
    if not m:
        return base_url
    return urljoin(base_url, html.unescape(m.group(1)))


def submit_form(session: requests.Session, page_html: str, page_url: str, extra=None):
    form_html = find_form_with_fields(page_html, ("samlresponse",)) or find_first_form(page_html)
    if not form_html:
        return None, None
    data = parse_form_inputs(form_html)
    if extra:
        data.update(extra)
    action = form_action(form_html, page_url)
    resp = session.post(action, data=data, allow_redirects=True)
    return resp.text, resp.url


def login(session: requests.Session, username: str, password: str, totp: str | None):
    resp = session.get(START_URL, allow_redirects=True)
    html_text = resp.text
    url = resp.url

    if "id=\"username\"" not in html_text or "id=\"password\"" not in html_text:
        raise SystemExit(f"Unexpected login page: {url}")

    form_html = find_form_with_fields(html_text, ("username", "password")) or find_first_form(html_text)
    if not form_html:
        raise SystemExit("Could not find login form")
    data = parse_form_inputs(form_html)
    data["username"] = username
    data["password"] = password
    if "totp" in html_text.lower():
        if not totp:
            totp = getpass.getpass("2FA code: ")
        data["totp"] = totp.strip()

    action = form_action(form_html, url)
    resp = session.post(action, data=data, allow_redirects=True)
    html_text = resp.text
    url = resp.url

    for _ in range(4):
        if "SAMLResponse" in html_text or "RelayState" in html_text:
            next_html, next_url = submit_form(session, html_text, url)
            if not next_html:
                break
            html_text, url = next_html, next_url
            continue
        break

    return html_text, url


def extract_urls(page_html: str, page_url: str):
    found = []
    patterns = [
        r'https?://[^"\'\s>]+?(?:mp4|m3u8|mpd)(?:[^"\'\s<)]*)?',
        r'/[^"\'\s>]+?(?:mp4|m3u8|mpd)(?:[^"\'\s<)]*)?',
        r'href="([^"]*download[^"]*)"',
        r'src="([^"]*download[^"]*)"',
    ]
    for pat in patterns:
        for m in re.finditer(pat, page_html, re.I):
            url = m.group(1) if m.lastindex else m.group(0)
            url = html.unescape(url)
            url = url.replace("\\u0026", "&")
            url = url.replace("\\/", "/")
            if url.startswith("/"):
                url = urljoin(page_url, url)
            if url not in found:
                found.append(url)
    return found


def choose_source(urls):
    for u in urls:
        if ".mp4" in u:
            return u
    for u in urls:
        if ".m3u8" in u:
            return u
    for u in urls:
        if ".mpd" in u:
            return u
    return None


def parse_master_playlist(text: str, base_url: str):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    best = None
    for i, line in enumerate(lines):
        if line.startswith("#EXT-X-STREAM-INF") and i + 1 < len(lines):
            next_url = urljoin(base_url, lines[i + 1])
            bw = 0
            m = re.search(r'BANDWIDTH=(\d+)', line)
            if m:
                bw = int(m.group(1))
            if not best or bw > best[0]:
                best = (bw, next_url)
    return best[1] if best else None


def download_file(session: requests.Session, source_url: str, output_dir: Path):
    output_dir.mkdir(parents=True, exist_ok=True)
    if source_url.endswith(".m3u8"):
        playlist = session.get(source_url).text
        nested = parse_master_playlist(playlist, source_url)
        if nested:
            playlist = session.get(nested).text
            source_url = nested
        if "#EXT-X-KEY" in playlist:
            raise SystemExit("Encrypted HLS is not supported by this script")
        segments = []
        for line in playlist.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            segments.append(urljoin(source_url, line))
        if not segments:
            raise SystemExit("No HLS segments found")
        out = output_dir / "tuwel_video.ts"
        with out.open("wb") as f:
            for idx, seg in enumerate(segments, 1):
                print(f"Downloading segment {idx}/{len(segments)}", file=sys.stderr)
                r = session.get(seg, stream=True)
                r.raise_for_status()
                for chunk in r.iter_content(1024 * 256):
                    if chunk:
                        f.write(chunk)
        return out

    parsed = urlparse(source_url)
    name = Path(parsed.path).name or "tuwel_video.bin"
    out = output_dir / name
    with session.get(source_url, stream=True) as r:
        r.raise_for_status()
        total = r.headers.get("content-length")
        total = int(total) if total and total.isdigit() else None
        downloaded = 0
        with out.open("wb") as f:
            for chunk in r.iter_content(1024 * 256):
                if not chunk:
                    continue
                f.write(chunk)
                downloaded += len(chunk)
                if total:
                    print(f"{downloaded}/{total}", file=sys.stderr)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--credentials", default="credentials.txt")
    ap.add_argument("--totp", default=None)
    ap.add_argument("--url", default=TARGET_URL)
    ap.add_argument("--output-dir", default="downloads")
    args = ap.parse_args()

    username, password = read_credentials(Path(args.credentials))
    session = requests.Session()
    session.headers.update({"User-Agent": "Mozilla/5.0"})

    html_text, url = login(session, username, password, args.totp)
    if "error" in html_text.lower() and "Ungültige Anmeldung" in html_text:
        raise SystemExit("Login failed with invalid credentials")

    page = session.get(args.url)
    page.raise_for_status()
    html_text = page.text
    urls = extract_urls(html_text, page.url)
    source = choose_source(urls)

    if not source:
        print("Could not find a direct media URL. Candidates:", file=sys.stderr)
        for u in urls:
            print(u, file=sys.stderr)
        raise SystemExit(2)

    print(f"Using source: {source}", file=sys.stderr)
    out = download_file(session, source, Path(args.output_dir))
    print(out)


if __name__ == "__main__":
    main()
