"""Optional Flask server for Steganographer.

It only hands out the static files in web/. The app runs entirely in the browser,
so this server never sees images or messages.

    pip install -r requirements.txt
    python app.py        # then open http://localhost:5000
"""

from pathlib import Path

from flask import Flask

WEB_DIR = Path(__file__).resolve().parent / "web"

app = Flask(__name__, static_folder=str(WEB_DIR), static_url_path="")


@app.get("/")
def index():
    return app.send_static_file("index.html")


if __name__ == "__main__":
    app.run(debug=False, port=5000)
