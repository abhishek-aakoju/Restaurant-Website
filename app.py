"""Nirvana's Flask entry point for local development and WSGI."""

from nirvana import create_app

app = create_app()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000)
