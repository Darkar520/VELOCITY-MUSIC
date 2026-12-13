"""One JSON line in and one result out. No user config, cookies or diagnostic URLs."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bin" / "velocity-python"))
from yt_dlp import YoutubeDL


class Silent:
    def debug(self, *_args, **_kwargs):
        pass

    info = warning = error = debug


with YoutubeDL({
    "logger": Silent(), "quiet": True, "noplaylist": True, "socket_timeout": 4,
    "source_address": "0.0.0.0", "retries": 0, "extractor_retries": 0, "skip_download": True,
    "extractor_args": {"youtube": {"skip": ["hls", "dash", "translated_subs"]}},
}) as client:
    for line in sys.stdin:
        url = None
        try:
            params = json.loads(line)
            # YoutubeDL caches the compiled selector at initialization.
            # Rebuild it per request so an AAC-only client never receives Opus.
            client.params["format"] = params["selector"]
            client.format_selector = client.build_format_selector(params["selector"])
            data = client.extract_info("https://www.youtube.com/watch?v=" + params["videoId"], download=False)
            if data and data.get("protocol") == "https" and data.get("id") == params["videoId"]:
                url = data.get("url")
        except Exception:
            pass
        print(json.dumps({"url": url}), flush=True)
