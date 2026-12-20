import json
import urllib.error
import urllib.request

from database import haversine_m

# Public FOSSGIS OSRM servers. Fine for prototyping; self-host OSRM before real traffic.
OSRM_BASE = "https://routing.openstreetmap.de"
OSRM_PROFILES = {"walk": "routed-foot", "car": "routed-car", "boda": "routed-car"}

# Average urban speeds in metres per second, used for straight-line fallbacks.
FALLBACK_SPEEDS = {"walk": 1.4, "car": 9.0, "boda": 10.0}
BODA_DURATION_FACTOR = 0.85

USER_AGENT = "ShopQuest/0.1 (prototype)"


def describe_step(step: dict) -> str:
    maneuver = step.get("maneuver", {})
    kind = maneuver.get("type", "")
    modifier = maneuver.get("modifier", "")
    road = step.get("name") or "the road"

    if kind == "depart":
        return f"Head out on {road}"
    if kind == "arrive":
        return "You have arrived at the shop"
    if kind in ("roundabout", "rotary", "roundabout turn"):
        exit_number = maneuver.get("exit")
        if exit_number:
            return f"At the roundabout, take exit {exit_number} onto {road}"
        return f"Go through the roundabout onto {road}"
    if modifier == "uturn":
        return f"Make a U-turn onto {road}"
    if modifier == "straight":
        return f"Continue straight onto {road}"
    if kind in ("fork", "merge", "on ramp", "off ramp"):
        return f"Keep {modifier} onto {road}" if modifier else f"Continue onto {road}"
    if kind in ("new name", "continue", "notification"):
        return f"Continue onto {road}"
    if modifier:
        return f"Turn {modifier} onto {road}"
    return f"Continue onto {road}"


def straight_line_route(from_lat: float, from_lng: float, to_lat: float, to_lng: float, mode: str) -> dict:
    distance = haversine_m(from_lat, from_lng, to_lat, to_lng)
    return {
        "source": "straight",
        "distance_m": round(distance, 1),
        "duration_s": round(distance / FALLBACK_SPEEDS[mode], 1),
        "coordinates": [[from_lat, from_lng], [to_lat, to_lng]],
        "steps": [
            {"instruction": "Head straight towards the shop", "distance_m": round(distance, 1)},
            {"instruction": "You have arrived at the shop", "distance_m": 0},
        ],
    }


def get_route(from_lat: float, from_lng: float, to_lat: float, to_lng: float, mode: str) -> dict:
    profile = OSRM_PROFILES[mode]
    url = (
        f"{OSRM_BASE}/{profile}/route/v1/driving/"
        f"{from_lng},{from_lat};{to_lng},{to_lat}"
        "?overview=full&geometries=geojson&steps=true"
    )
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})

    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            data = json.loads(response.read().decode())
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        return straight_line_route(from_lat, from_lng, to_lat, to_lng, mode)

    routes = data.get("routes") or []
    if data.get("code") != "Ok" or not routes:
        return straight_line_route(from_lat, from_lng, to_lat, to_lng, mode)

    route = routes[0]
    coordinates = [[lat, lng] for lng, lat in route["geometry"]["coordinates"]]
    steps = [
        {"instruction": describe_step(step), "distance_m": round(step.get("distance", 0), 1)}
        for leg in route.get("legs", [])
        for step in leg.get("steps", [])
    ]
    duration = route.get("duration", 0)
    if mode == "boda":
        duration *= BODA_DURATION_FACTOR

    return {
        "source": "osrm",
        "distance_m": round(route.get("distance", 0), 1),
        "duration_s": round(duration, 1),
        "coordinates": coordinates,
        "steps": steps,
    }
