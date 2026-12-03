from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


class RequestHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        if urlsplit(self.path).path in ("/", "/index.html"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    public = Path(__file__).resolve().parent.parent / "public"
    handler = partial(RequestHandler, directory=str(public))
    with ThreadingHTTPServer(("0.0.0.0", 8000), handler) as server:
        print("Serving http://0.0.0.0:8000", flush=True)
        server.serve_forever()
