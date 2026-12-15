"""One JSON line in and one result out. No user config, cookies or diagnostic URLs."""
import json
import sys
import re
from contextlib import ExitStack
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bin" / "velocity-python"))
from yt_dlp import YoutubeDL


def restriction(error):
    # Return only an enumerated result. Never send provider text to callers.
    text = str(error).lower()
    for code, pattern in (
        ("YT_PREMIUM_REQUIRED", r"music premium|premium members"),
        ("YT_AUTH_REQUIRED", r"sign in to|login required|confirm your age|age.restricted|members.only"),
        ("YT_GEO_RESTRICTED", r"not available in your country|geo.restrict|country.restrict|region.restrict"),
        ("YT_VIDEO_UNAVAILABLE", r"video unavailable|private video|has been removed|no longer available"),
    ):
        if re.search(pattern, text):
            return code
    return None


class Silent:
    def debug(self, *_args, **_kwargs):
        pass

    info = warning = error = debug


def new_client():
    return YoutubeDL({
        "logger": Silent(), "quiet": True, "noplaylist": True, "socket_timeout": 8,
        "source_address": "0.0.0.0", "retries": 1, "extractor_retries": 1, "skip_download": True,
        # Resolve only player and audio metadata.
        "js_runtimes": {"node": {}},
        "extractor_args": {"youtube": {
            "skip": ["hls", "dash", "translated_subs"],
            "player_skip": ["initial_data", "configs"],
        }},
    })


with ExitStack() as stack:
    client = stack.enter_context(new_client())
    for line in sys.stdin:
        url = None
        code = None
        try:
            params = json.loads(line)
            # A valid-looking URL may fail the media range check. Discard
            # stale extractor state, keeping the Python process warm.
            if params.get("refreshMetadata"):
                stack.close()
                client = stack.enter_context(new_client())
            # YoutubeDL caches the compiled selector at initialization.
            # Rebuild it per request so an AAC-only client never receives Opus.
            client.params["format"] = params["selector"]
            client.format_selector = client.build_format_selector(params["selector"])
            data = client.extract_info("https://www.youtube.com/watch?v=" + params["videoId"], download=False)
            if data and data.get("protocol") == "https" and data.get("id") == params["videoId"]:
                url = data.get("url")
        except Exception as error:
            code = restriction(error)
        print(json.dumps({"url": url, "code": code}), flush=True)
