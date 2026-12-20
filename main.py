import json
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from database import get_db, haversine_m, hash_password, init_db, utc_now, verify_password
from routing import get_route

STATIC_DIR = Path(__file__).parent / "static"

FIRST_VISIT_COINS = 50
MAX_DISTANCE_BONUS = 50
REPEAT_VISIT_COINS = 5

Mode = Literal["walk", "car", "boda"]


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(title="ShopQuest", version="0.1.0", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# ---------- Models ----------

class PlayerIn(BaseModel):
    name: str = Field(min_length=1, max_length=40)


class VisitIn(BaseModel):
    player_id: int
    business_id: int
    mode: Mode
    distance_m: float = Field(ge=0, le=200_000)


class MessageIn(BaseModel):
    body: str = Field(min_length=1, max_length=1000)


class CustomerMessageIn(MessageIn):
    player_id: int


class ServiceItem(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    price: float | None = Field(default=None, ge=0)


class BusinessIn(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    category: str = Field(min_length=2, max_length=40)
    description: str = Field(default="", max_length=500)
    landmark: str = Field(default="", max_length=160)
    phone: str = Field(default="", max_length=30)
    hours: str = Field(default="", max_length=80)
    lat: float = Field(ge=-90, le=90)
    lng: float = Field(ge=-180, le=180)
    services: list[ServiceItem] = Field(default_factory=list, max_length=30)
    promo_text: str = Field(default="", max_length=200)
    promo_code: str = Field(default="", max_length=30)


class OwnerRegisterIn(BaseModel):
    name: str = Field(min_length=2, max_length=60)
    email: str = Field(min_length=5, max_length=120, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    password: str = Field(min_length=8, max_length=128)


class OwnerLoginIn(BaseModel):
    email: str
    password: str


# ---------- Helpers ----------

def public_business(row, origin: tuple[float, float] | None = None) -> dict:
    data = {
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "description": row["description"],
        "landmark": row["landmark"],
        "phone": row["phone"],
        "hours": row["hours"],
        "lat": row["lat"],
        "lng": row["lng"],
        "services": json.loads(row["services_json"]),
        "promo_text": row["promo_text"],
        "has_owner": row["owner_id"] is not None,
    }
    if origin:
        data["distance_m"] = round(haversine_m(origin[0], origin[1], row["lat"], row["lng"]), 1)
    return data


def player_has_visited(conn, player_id: int, business_id: int) -> bool:
    row = conn.execute(
        "SELECT 1 FROM visits WHERE player_id = ? AND business_id = ? LIMIT 1",
        (player_id, business_id),
    ).fetchone()
    return row is not None


def fetch_player(conn, player_id: int):
    player = conn.execute("SELECT * FROM players WHERE id = ?", (player_id,)).fetchone()
    if not player:
        raise HTTPException(status_code=404, detail="Player not found")
    return player


def fetch_business(conn, business_id: int):
    business = conn.execute("SELECT * FROM businesses WHERE id = ?", (business_id,)).fetchone()
    if not business:
        raise HTTPException(status_code=404, detail="Business not found")
    return business


def current_owner(authorization: str = Header(default="")) -> dict:
    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Login required")
    conn = get_db()
    row = conn.execute(
        """
        SELECT o.id, o.name, o.email FROM sessions s
        JOIN owners o ON o.id = s.owner_id
        WHERE s.token = ?
        """,
        (token,),
    ).fetchone()
    conn.close()
    if not row:
        raise HTTPException(status_code=401, detail="Session expired, please log in again")
    return {"id": row["id"], "name": row["name"], "email": row["email"], "token": token}


def create_session(conn, owner_id: int) -> str:
    token = secrets.token_urlsafe(32)
    conn.execute(
        "INSERT INTO sessions (token, owner_id, created_at) VALUES (?, ?, ?)",
        (token, owner_id, utc_now()),
    )
    return token


# ---------- Pages ----------

@app.get("/")
def game_page():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/owner")
def owner_page():
    return FileResponse(STATIC_DIR / "owner.html")


# ---------- Players ----------

@app.post("/api/players")
def create_player(body: PlayerIn):
    conn = get_db()
    cur = conn.execute(
        "INSERT INTO players (name, coins, created_at) VALUES (?, 0, ?)",
        (body.name.strip(), utc_now()),
    )
    conn.commit()
    player = dict(fetch_player(conn, cur.lastrowid))
    conn.close()
    return player


@app.get("/api/players/{player_id}")
def get_player(player_id: int):
    conn = get_db()
    player = dict(fetch_player(conn, player_id))
    stamps = conn.execute(
        """
        SELECT b.id AS business_id, b.name, b.category, b.landmark,
               COUNT(v.id) AS visits, MIN(v.created_at) AS first_visit_at
        FROM visits v JOIN businesses b ON b.id = v.business_id
        WHERE v.player_id = ?
        GROUP BY b.id
        ORDER BY first_visit_at DESC
        """,
        (player_id,),
    ).fetchall()
    conn.close()
    player["stamps"] = [dict(s) for s in stamps]
    return player


# ---------- Businesses ----------

@app.get("/api/categories")
def list_categories():
    conn = get_db()
    rows = conn.execute("SELECT DISTINCT category FROM businesses ORDER BY category").fetchall()
    conn.close()
    return [r["category"] for r in rows]


@app.get("/api/businesses")
def search_businesses(
    q: str = "",
    category: str = "",
    lat: float | None = None,
    lng: float | None = None,
):
    conn = get_db()
    rows = conn.execute("SELECT * FROM businesses").fetchall()
    conn.close()

    origin = (lat, lng) if lat is not None and lng is not None else None
    needle = q.strip().lower()
    results = []
    for row in rows:
        if category and row["category"] != category:
            continue
        if needle:
            haystack = " ".join(
                [row["name"], row["category"], row["description"], row["landmark"], row["services_json"]]
            ).lower()
            if needle not in haystack:
                continue
        results.append(public_business(row, origin))

    if origin:
        results.sort(key=lambda b: b["distance_m"])
    else:
        results.sort(key=lambda b: b["name"])
    return results


@app.get("/api/businesses/{business_id}")
def get_business(business_id: int, player_id: int | None = None):
    conn = get_db()
    row = fetch_business(conn, business_id)
    data = public_business(row)
    data["visited"] = bool(player_id and player_has_visited(conn, player_id, business_id))
    data["promo_code"] = row["promo_code"] if data["visited"] else None
    conn.close()
    return data


# ---------- Routing ----------

@app.get("/api/route")
def route(
    from_lat: float = Query(ge=-90, le=90),
    from_lng: float = Query(ge=-180, le=180),
    to_lat: float = Query(ge=-90, le=90),
    to_lng: float = Query(ge=-180, le=180),
    mode: Mode = "walk",
):
    return get_route(from_lat, from_lng, to_lat, to_lng, mode)


# ---------- Visits ----------

@app.post("/api/visits")
def record_visit(body: VisitIn):
    conn = get_db()
    fetch_player(conn, body.player_id)
    business = fetch_business(conn, body.business_id)

    first_visit = not player_has_visited(conn, body.player_id, body.business_id)
    if first_visit:
        coins = FIRST_VISIT_COINS + min(MAX_DISTANCE_BONUS, int(body.distance_m // 100))
    else:
        coins = REPEAT_VISIT_COINS

    conn.execute(
        """
        INSERT INTO visits (player_id, business_id, mode, distance_m, coins_earned, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (body.player_id, body.business_id, body.mode, body.distance_m, coins, utc_now()),
    )
    conn.execute("UPDATE players SET coins = coins + ? WHERE id = ?", (coins, body.player_id))
    conn.commit()
    player = dict(fetch_player(conn, body.player_id))
    conn.close()

    return {
        "coins_earned": coins,
        "first_visit": first_visit,
        "promo_text": business["promo_text"],
        "promo_code": business["promo_code"],
        "player": player,
    }


# ---------- Customer chat ----------

@app.get("/api/businesses/{business_id}/messages")
def customer_messages(business_id: int, player_id: int):
    conn = get_db()
    fetch_business(conn, business_id)
    fetch_player(conn, player_id)
    rows = conn.execute(
        """
        SELECT id, sender, body, created_at FROM messages
        WHERE business_id = ? AND player_id = ?
        ORDER BY id
        """,
        (business_id, player_id),
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


@app.post("/api/businesses/{business_id}/messages")
def send_customer_message(business_id: int, body: CustomerMessageIn):
    conn = get_db()
    business = fetch_business(conn, business_id)
    fetch_player(conn, body.player_id)
    if business["owner_id"] is None:
        conn.close()
        raise HTTPException(status_code=400, detail="This business hasn't set up chat yet")
    conn.execute(
        "INSERT INTO messages (business_id, player_id, sender, body, created_at) VALUES (?, ?, 'customer', ?, ?)",
        (business_id, body.player_id, body.body.strip(), utc_now()),
    )
    conn.commit()
    conn.close()
    return {"ok": True}


# ---------- Owner accounts ----------

@app.post("/api/owner/register")
def owner_register(body: OwnerRegisterIn):
    email = body.email.strip().lower()
    conn = get_db()
    if conn.execute("SELECT 1 FROM owners WHERE email = ?", (email,)).fetchone():
        conn.close()
        raise HTTPException(status_code=400, detail="An account with this email already exists")
    pw_hash, salt = hash_password(body.password)
    cur = conn.execute(
        "INSERT INTO owners (name, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)",
        (body.name.strip(), email, pw_hash, salt, utc_now()),
    )
    token = create_session(conn, cur.lastrowid)
    conn.commit()
    conn.close()
    return {"token": token}


@app.post("/api/owner/login")
def owner_login(body: OwnerLoginIn):
    conn = get_db()
    owner = conn.execute("SELECT * FROM owners WHERE email = ?", (body.email.strip().lower(),)).fetchone()
    if not owner or not verify_password(body.password, owner["password_hash"], owner["salt"]):
        conn.close()
        raise HTTPException(status_code=401, detail="Wrong email or password")
    token = create_session(conn, owner["id"])
    conn.commit()
    conn.close()
    return {"token": token}


@app.post("/api/owner/logout")
def owner_logout(owner: dict = Depends(current_owner)):
    conn = get_db()
    conn.execute("DELETE FROM sessions WHERE token = ?", (owner["token"],))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.get("/api/owner/me")
def owner_me(owner: dict = Depends(current_owner)):
    conn = get_db()
    row = conn.execute("SELECT * FROM businesses WHERE owner_id = ?", (owner["id"],)).fetchone()
    business = None
    stats = {"total_visits": 0, "unique_visitors": 0, "unread_messages": 0}
    if row:
        business = public_business(row)
        business["promo_code"] = row["promo_code"]
        visit_stats = conn.execute(
            "SELECT COUNT(*) AS total, COUNT(DISTINCT player_id) AS uniq FROM visits WHERE business_id = ?",
            (row["id"],),
        ).fetchone()
        unread = conn.execute(
            "SELECT COUNT(*) FROM messages WHERE business_id = ? AND sender = 'customer' AND read_by_owner = 0",
            (row["id"],),
        ).fetchone()[0]
        stats = {
            "total_visits": visit_stats["total"],
            "unique_visitors": visit_stats["uniq"],
            "unread_messages": unread,
        }
    conn.close()
    return {"owner": {k: owner[k] for k in ("id", "name", "email")}, "business": business, "stats": stats}


@app.put("/api/owner/business")
def owner_save_business(body: BusinessIn, owner: dict = Depends(current_owner)):
    values = (
        body.name.strip(), body.category.strip(), body.description.strip(), body.landmark.strip(),
        body.phone.strip(), body.hours.strip(), body.lat, body.lng,
        json.dumps([s.model_dump() for s in body.services]),
        body.promo_text.strip(), body.promo_code.strip().upper(),
    )
    conn = get_db()
    existing = conn.execute("SELECT id FROM businesses WHERE owner_id = ?", (owner["id"],)).fetchone()
    if existing:
        conn.execute(
            """
            UPDATE businesses SET name = ?, category = ?, description = ?, landmark = ?, phone = ?,
                hours = ?, lat = ?, lng = ?, services_json = ?, promo_text = ?, promo_code = ?
            WHERE id = ?
            """,
            (*values, existing["id"]),
        )
    else:
        conn.execute(
            """
            INSERT INTO businesses (
                name, category, description, landmark, phone, hours, lat, lng,
                services_json, promo_text, promo_code, owner_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (*values, owner["id"], utc_now()),
        )
    conn.commit()
    conn.close()
    return owner_me(owner)


def owner_business_id(conn, owner: dict) -> int:
    row = conn.execute("SELECT id FROM businesses WHERE owner_id = ?", (owner["id"],)).fetchone()
    if not row:
        conn.close()
        raise HTTPException(status_code=400, detail="Create your business listing first")
    return row["id"]


@app.get("/api/owner/conversations")
def owner_conversations(owner: dict = Depends(current_owner)):
    conn = get_db()
    business_id = owner_business_id(conn, owner)
    rows = conn.execute(
        """
        SELECT p.id AS player_id, p.name AS player_name,
               MAX(m.id) AS last_message_id,
               SUM(CASE WHEN m.sender = 'customer' AND m.read_by_owner = 0 THEN 1 ELSE 0 END) AS unread
        FROM messages m JOIN players p ON p.id = m.player_id
        WHERE m.business_id = ?
        GROUP BY p.id
        ORDER BY last_message_id DESC
        """,
        (business_id,),
    ).fetchall()
    conversations = []
    for r in rows:
        last = conn.execute(
            "SELECT sender, body, created_at FROM messages WHERE id = ?", (r["last_message_id"],)
        ).fetchone()
        conversations.append({
            "player_id": r["player_id"],
            "player_name": r["player_name"],
            "unread": r["unread"],
            "last_sender": last["sender"],
            "last_body": last["body"],
            "last_at": last["created_at"],
        })
    conn.close()
    return conversations


@app.get("/api/owner/conversations/{player_id}")
def owner_thread(player_id: int, owner: dict = Depends(current_owner)):
    conn = get_db()
    business_id = owner_business_id(conn, owner)
    rows = conn.execute(
        """
        SELECT id, sender, body, created_at FROM messages
        WHERE business_id = ? AND player_id = ?
        ORDER BY id
        """,
        (business_id, player_id),
    ).fetchall()
    conn.execute(
        "UPDATE messages SET read_by_owner = 1 WHERE business_id = ? AND player_id = ? AND sender = 'customer'",
        (business_id, player_id),
    )
    conn.commit()
    conn.close()
    return [dict(r) for r in rows]


@app.post("/api/owner/conversations/{player_id}")
def owner_reply(player_id: int, body: MessageIn, owner: dict = Depends(current_owner)):
    conn = get_db()
    business_id = owner_business_id(conn, owner)
    has_thread = conn.execute(
        "SELECT 1 FROM messages WHERE business_id = ? AND player_id = ? LIMIT 1",
        (business_id, player_id),
    ).fetchone()
    if not has_thread:
        conn.close()
        raise HTTPException(status_code=404, detail="No conversation with this customer")
    conn.execute(
        "INSERT INTO messages (business_id, player_id, sender, body, read_by_owner, created_at) VALUES (?, ?, 'owner', ?, 1, ?)",
        (business_id, player_id, body.body.strip(), utc_now()),
    )
    conn.commit()
    conn.close()
    return {"ok": True}
