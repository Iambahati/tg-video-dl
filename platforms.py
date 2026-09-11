"""Allowlist of supported source domains, mapped to a human-readable platform name."""

DOMAIN_TO_PLATFORM = {
    "twitter.com": "Twitter/X",
    "x.com": "Twitter/X",
    "mobile.twitter.com": "Twitter/X",
    "video.twimg.com": "Twitter/X",
    "tiktok.com": "TikTok",
    "vm.tiktok.com": "TikTok",
    "vt.tiktok.com": "TikTok",
    "instagram.com": "Instagram",
    "instagr.am": "Instagram",
    "youtube.com": "YouTube",
    "youtu.be": "YouTube",
    "m.youtube.com": "YouTube",
}


def detect_platform(url: str) -> str | None:
    """Return the platform name for a URL's domain, or None if unsupported."""
    from urllib.parse import urlparse

    netloc = urlparse(url).netloc.lower()
    netloc = netloc.removeprefix("www.")
    return DOMAIN_TO_PLATFORM.get(netloc)
