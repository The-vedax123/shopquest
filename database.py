import hashlib
import hmac
import json
import math
import secrets
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

DB_PATH = Path(__file__).parent / "shopquest.db"

DEMO_OWNER_EMAIL = "demo@shopquest.zm"
DEMO_OWNER_PASSWORD = "demo1234"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlng / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 200_000)
    return digest.hex(), salt


def verify_password(password: str, password_hash: str, salt: str) -> bool:
    candidate, _ = hash_password(password, salt)
    return hmac.compare_digest(candidate, password_hash)


SCHEMA = """
CREATE TABLE IF NOT EXISTS owners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS businesses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER UNIQUE REFERENCES owners(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    landmark TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    hours TEXT NOT NULL DEFAULT '',
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    services_json TEXT NOT NULL DEFAULT '[]',
    promo_text TEXT NOT NULL DEFAULT '',
    promo_code TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS players (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    coins INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    distance_m REAL NOT NULL DEFAULT 0,
    coins_earned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    sender TEXT NOT NULL CHECK (sender IN ('customer', 'owner')),
    body TEXT NOT NULL,
    read_by_owner INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_visits_player ON visits(player_id);
CREATE INDEX IF NOT EXISTS idx_visits_business ON visits(business_id);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(business_id, player_id);
"""

# Fictional demo businesses placed around real Lusaka landmarks.
DEMO_BUSINESSES = [
    {
        "name": "Chanda's Fresh Cuts",
        "category": "Barber & Salon",
        "description": "Fades, beard trims and kids' cuts. Solar-powered clippers, so we stay open during load shedding.",
        "landmark": "Opposite the main bus stop on Cairo Road",
        "phone": "+260 97 000 0101",
        "hours": "Mon-Sat 07:00-20:00",
        "lat": -15.4166, "lng": 28.2822,
        "services": [
            {"name": "Haircut", "price": 40}, {"name": "Fade + beard trim", "price": 60},
            {"name": "Kids' cut", "price": 25},
        ],
        "promo_text": "Arrive through ShopQuest and get 10% off any cut.",
        "promo_code": "CUTS10",
    },
    {
        "name": "Mwila Phone Repairs",
        "category": "Phone Repair",
        "description": "Screen replacements, charging ports and battery swaps, usually same-day.",
        "landmark": "Inside Soweto Market, near the main gate",
        "phone": "+260 96 000 0202",
        "hours": "Mon-Sat 08:00-18:00",
        "lat": -15.4197, "lng": 28.2728,
        "services": [
            {"name": "Screen replacement", "price": 350}, {"name": "Charging port repair", "price": 120},
            {"name": "Battery replacement", "price": 200},
        ],
        "promo_text": "Free phone diagnosis for ShopQuest visitors.",
        "promo_code": "FIXFREE",
    },
    {
        "name": "Nshima Palace",
        "category": "Restaurant",
        "description": "Nshima with village chicken, kapenta, beans and rape. Big portions, fair prices.",
        "landmark": "Behind Levy Junction, next to the car park exit",
        "phone": "+260 97 000 0303",
        "hours": "Daily 11:00-21:00",
        "lat": -15.4139, "lng": 28.2896,
        "services": [
            {"name": "Nshima + village chicken", "price": 85}, {"name": "Nshima + kapenta", "price": 55},
            {"name": "Nshima + beans", "price": 40},
        ],
        "promo_text": "Free drink with any plate when you arrive via ShopQuest.",
        "promo_code": "DRINKFREE",
    },
    {
        "name": "Sunrise Solar Supplies",
        "category": "Solar & Electrical",
        "description": "Panels, inverters, batteries and installation for homes and small shops.",
        "landmark": "Great East Road, 200m past Arcades",
        "phone": "+260 95 000 0404",
        "hours": "Mon-Fri 08:00-17:00, Sat 08:00-13:00",
        "lat": -15.4009, "lng": 28.3248,
        "services": [
            {"name": "Home solar kit (1kW)", "price": 9500}, {"name": "Inverter installation", "price": 800},
            {"name": "Battery health check", "price": 150},
        ],
        "promo_text": "Free site visit for ShopQuest customers.",
        "promo_code": "SUNVISIT",
    },
    {
        "name": "Kabwata Family Pharmacy",
        "category": "Pharmacy",
        "description": "Prescriptions, baby care, blood pressure checks and malaria tests.",
        "landmark": "Next to Kabwata Cultural Village entrance",
        "phone": "+260 97 000 0505",
        "hours": "Daily 07:30-21:30",
        "lat": -15.4352, "lng": 28.3016,
        "services": [
            {"name": "Blood pressure check", "price": 20}, {"name": "Malaria rapid test", "price": 50},
            {"name": "Prescription filling", "price": None},
        ],
        "promo_text": "Free BP check with any purchase.",
        "promo_code": "BPFREE",
    },
    {
        "name": "Kamwala Build & Hardware",
        "category": "Hardware",
        "description": "Cement, roofing sheets, plumbing and electrical fittings. Delivery in Lusaka.",
        "landmark": "Kamwala trading area, blue gate near the railway",
        "phone": "+260 96 000 0606",
        "hours": "Mon-Sat 07:00-18:00",
        "lat": -15.4298, "lng": 28.2876,
        "services": [
            {"name": "Cement (50kg bag)", "price": 145}, {"name": "Delivery within Lusaka", "price": 250},
            {"name": "Plumbing fittings consult", "price": None},
        ],
        "promo_text": "K50 off delivery on orders over K2,000.",
        "promo_code": "BUILD50",
    },
    {
        "name": "Tiyende Tailors",
        "category": "Tailor",
        "description": "Chitenge dresses, suits and school uniforms. Alterations while you wait.",
        "landmark": "Manda Hill, ground floor near the food court side entrance",
        "phone": "+260 97 000 0707",
        "hours": "Mon-Sat 09:00-18:00",
        "lat": -15.3978, "lng": 28.3062,
        "services": [
            {"name": "Chitenge dress", "price": 350}, {"name": "Trouser alteration", "price": 50},
            {"name": "School uniform set", "price": 280},
        ],
        "promo_text": "Free hemming with any new outfit.",
        "promo_code": "HEMFREE",
    },
    {
        "name": "Woodlands Auto Care",
        "category": "Auto Repair",
        "description": "Services, brakes, tyres and diagnostics for cars and bodas.",
        "landmark": "Woodlands, opposite the filling station on Chindo Road",
        "phone": "+260 95 000 0808",
        "hours": "Mon-Sat 07:30-17:30",
        "lat": -15.4321, "lng": 28.3235,
        "services": [
            {"name": "Full car service", "price": 1200}, {"name": "Brake pads (per axle)", "price": 450},
            {"name": "Boda service", "price": 300},
        ],
        "promo_text": "Free computer diagnosis with any service.",
        "promo_code": "DIAGFREE",
    },
    {
        "name": "Chelstone Fresh Grocers",
        "category": "Grocery",
        "description": "Fresh vegetables, mealie meal, cooking oil and household basics.",
        "landmark": "Chelstone, near the clinic roundabout",
        "phone": "+260 97 000 0909",
        "hours": "Daily 07:00-20:00",
        "lat": -15.3672, "lng": 28.3745,
        "services": [
            {"name": "Mealie meal (25kg)", "price": 280}, {"name": "Cooking oil (2L)", "price": 95},
            {"name": "Vegetable bundle", "price": 30},
        ],
        "promo_text": "Free vegetable bundle on orders over K300.",
        "promo_code": "VEGGIES",
    },
    {
        "name": "UNZA Print & Copy",
        "category": "Printing",
        "description": "Printing, binding, passport photos and CV typing.",
        "landmark": "Great East Road, outside the UNZA main gate",
        "phone": "+260 96 000 1010",
        "hours": "Mon-Sat 07:00-19:00",
        "lat": -15.3921, "lng": 28.3283,
        "services": [
            {"name": "B&W print (per page)", "price": 1}, {"name": "Binding", "price": 25},
            {"name": "Passport photos (4)", "price": 40},
        ],
        "promo_text": "10 free prints for first-time ShopQuest visitors.",
        "promo_code": "PRINT10",
    },
]


def init_db() -> None:
    conn = get_db()
    conn.executescript(SCHEMA)

    if conn.execute("SELECT COUNT(*) FROM businesses").fetchone()[0] == 0:
        now = utc_now()
        pw_hash, salt = hash_password(DEMO_OWNER_PASSWORD)
        cur = conn.execute(
            "INSERT INTO owners (name, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)",
            ("Chanda (demo owner)", DEMO_OWNER_EMAIL, pw_hash, salt, now),
        )
        demo_owner_id = cur.lastrowid

        for index, b in enumerate(DEMO_BUSINESSES):
            conn.execute(
                """
                INSERT INTO businesses (
                    owner_id, name, category, description, landmark, phone, hours,
                    lat, lng, services_json, promo_text, promo_code, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    demo_owner_id if index == 0 else None,
                    b["name"], b["category"], b["description"], b["landmark"], b["phone"], b["hours"],
                    b["lat"], b["lng"], json.dumps(b["services"]), b["promo_text"], b["promo_code"], now,
                ),
            )

    conn.commit()
    conn.close()
