"""Render shared Jinja pages and embed static assets into one deployable Worker module."""

import base64
import json
import mimetypes
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, select_autoescape


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "nirvana"
STATIC = APP / "static"
DIST = ROOT / "dist"
SERVER = DIST / "server"
MANIFEST = ROOT / ".openai" / "hosting.json"
TITLES = {
    "home": "Home", "menu": "Menu", "cart": "Cart", "booking": "Book a table",
    "checkout": "Checkout", "orders": "My orders", "order": "Order status",
    "access_gate": "Checking sign-in", "login": "Log in", "register": "Sign up", "admin_login": "Admin login",
    "admin": "Dashboard", "not_found": "Page unavailable", "dish": "Dish details",
    "about": "About", "services": "Services", "contacts": "Contact",
}


def inline_json(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"))


def build():
    pages_template = Environment(
        loader=FileSystemLoader(APP / "templates"), autoescape=select_autoescape(("html",))
    ).get_template("pages.html")
    pages = {name: pages_template.render(page=name, title=title, is_sites=True) for name, title in TITLES.items()}
    assets = {}
    for file in sorted(STATIC.rglob("*")):
        if not file.is_file():
            continue
        mime = mimetypes.guess_type(file)[0] or "application/octet-stream"
        binary = file.suffix not in {".css", ".js", ".svg"}
        content = base64.b64encode(file.read_bytes()).decode("ascii") if binary else file.read_text(encoding="utf-8")
        assets["/static/" + file.relative_to(STATIC).as_posix()] = {
            "type": mime + ("" if binary else "; charset=utf-8"), "binary": binary, "content": content,
        }
    seed = json.loads((APP / "seed.json").read_text(encoding="utf-8"))
    worker = (ROOT / "worker" / "index.js").read_text(encoding="utf-8")
    lines = (f"const ASSETS = {inline_json(assets)}", f"const PAGES = {inline_json(pages)}", f"const SEED = {inline_json(seed)}")
    worker = worker.replace("import { ASSETS, PAGES, SEED } from './generated.js'", "\n".join(lines), 1)
    SERVER.mkdir(parents=True, exist_ok=True)
    (DIST / ".openai").mkdir(exist_ok=True)
    (SERVER / "index.js").write_text(worker, encoding="utf-8")
    (DIST / ".openai" / "hosting.json").write_bytes(MANIFEST.read_bytes())
    print("Built Sites Worker with shared Jinja pages and static assets.")


if __name__ == "__main__":
    build()
