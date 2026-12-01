import json
import time
import math
import re
from pathlib import Path
from datetime import datetime, timezone
from collections import Counter

DATA = Path("data")
NOW = int(time.time())

LATEST_MAX_AGE = 420
FIVE_MAX_AGE = 600
HOUR_MAX_AGE = 4500
DOWNLOAD_MAX_AGE = 600
ALLOCATION = {"bulk": 4, "weapon": 2, "armour": 1, "flex": 1}
EQUIPMENT_BUDGET = 35_000_000
WEAPON = re.compile(r"\b(?:sword|greatsword|longsword|scimitar|rapier|axe|mace|maul|halberd|spear|lance|bow|crossbow|staff|staves|wand|scythe|whip|dagger|fang|claws|voidwaker|blowpipe|chainmace|sceptre|scepter|hasta)\b", re.I)
ARMOUR = re.compile(r"\b(?:helm|helmet|mask|platebody|platelegs|plateskirt|chestplate|tassets|greaves|cuirass|armour|robe|robes|boots|gloves|gauntlets|shield|buckler|defender|chainbody|chaps|coif)\b", re.I)
JEWELLERY = re.compile(r"\b(?:ring|amulet|necklace|bracelet|lightbearer|tormented)\b", re.I)
NON_GEAR = re.compile(r"\b(?:kit|ornament|shard|shards|token|tokens|seed|fragment|pieces|scroll|mould)\b", re.I)


def market_class(name):
    if NON_GEAR.search(name):
        return "bulk"
    if WEAPON.search(name):
        return "weapon"
    if ARMOUR.search(name):
        return "armour"
    if JEWELLERY.search(name):
        return "jewellery"
    return "bulk"

def load(name):
    return json.loads((DATA / name).read_text())

def save(name, content):
    path = DATA / name
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(content, indent=2))
    temp.replace(path)

def interval_age(feed, duration):
    stamp = feed.get("timestamp")
    if not isinstance(stamp, (int, float)):
        return None
    return NOW - (stamp + duration)

def fresh(age, maximum):
    return age is not None and 0 <= age <= maximum

def positive(value):
    return isinstance(value, (int, float)) and value > 0

TAX_REGISTRY = json.loads((Path(__file__).resolve().parent / "cloudflare" / "ge-tax.json").read_text())

def is_tax_exempt(item_id):
    return str(item_id) in TAX_REGISTRY["items"]

def tax(item_id, price):
    return 0 if is_tax_exempt(item_id) else min(TAX_REGISTRY["cap_gp"], price * TAX_REGISTRY["rate_percent"] // 100)

def cycle_model(quantity, net, limit, high_volume, low_volume, hourly):
    # Model each leg separately at 5% of observed market volume.
    buy_per_minute = low_volume / 100
    sell_per_minute = high_volume / 100
    if hourly:
        buy_per_minute = min(buy_per_minute, hourly[1] / 1200)
        sell_per_minute = min(sell_per_minute, hourly[0] / 1200)
    minutes = max(5, quantity / buy_per_minute) + max(5, quantity / sell_per_minute)
    hourly_profit = min(quantity * 60 / minutes, limit / 4) * net
    return round(minutes, 1), math.floor(hourly_profit)

def price_confidence(equipment, older_age, volume, hourly, deviation, roi):
    deductions = {}
    if older_age >= (300 if equipment else 120):
        deductions["older_transaction_side"] = 12
    if not hourly:
        deductions["hourly_confirmation_missing"] = 18
    if volume < (4 if equipment else 100):
        deductions["thin_window"] = 10
    if deviation > 0.025:
        deductions["latest_vs_window_deviation"] = 12
    if roi > 5:
        deductions["unusually_wide_margin"] = 10
    score = max(0, 100 - sum(deductions.values()))
    label = "verified" if score >= 90 else "caution" if score >= 70 else "blocked"
    return score, label, deductions

def scan():
    latest = load("latest.json")
    five = load("5m.json")

    try:
        hour = load("1h.json")
    except (OSError, ValueError):
        hour = {}
    hourly_source = "wiki_hourly"
    if not fresh(interval_age(hour, 3600), HOUR_MAX_AGE):
        try:
            rolling = load("rolling_1h.json")
        except (OSError, ValueError):
            rolling = {}
        if rolling.get("window_count") == 12 and fresh(interval_age(rolling, 3600), FIVE_MAX_AGE):
            hour = rolling
            hourly_source = "rolling_12x5m"

    mapping = load("mapping.json")

    if isinstance(mapping, dict):
        mapping = mapping.get("data", mapping)
        if isinstance(mapping, dict):
            mapping = list(mapping.values())

    latest_data = latest["data"]
    five_data = five["data"]
    hour_data = hour.get("data", {})

    updated = datetime.fromisoformat(
        (DATA / "updated.txt").read_text()
        .strip().replace("Z", "+00:00")
    )

    download_age = NOW - updated.timestamp()
    five_age = interval_age(five, 300)
    hour_age = interval_age(hour, 3600)

    download_ok = fresh(download_age, DOWNLOAD_MAX_AGE)
    five_ok = fresh(five_age, FIVE_MAX_AGE)
    hour_ok = fresh(hour_age, HOUR_MAX_AGE)

    mode = "rejected"

    if download_ok and five_ok:
        mode = "normal" if hour_ok else "provisional"

    results = []
    rejected = Counter()
    seen = set()
    evaluated = 0
    equipment_classes = {}

    for item in mapping:
        item_id = str(item["id"])

        if item_id in seen:
            continue
        seen.add(item_id)
        category = market_class(item["name"])
        equipment = category != "bulk"
        if equipment:
            equipment_classes[item_id] = category

        if mode == "rejected":
            rejected["feed_stale"] += 1
            continue

        l = latest_data.get(item_id, {})
        f = five_data.get(item_id, {})
        h = hour_data.get(item_id, {})

        high = l.get("high")
        low = l.get("low")
        high_time = l.get("highTime")
        low_time = l.get("lowTime")

        if not all(positive(x) for x in
                   [high, low, high_time, low_time]):
            rejected["missing_latest"] += 1
            continue

        if not all(fresh(NOW - t, LATEST_MAX_AGE)
                   for t in [high_time, low_time]):
            rejected["stale_trades"] += 1
            continue

        fh = f.get("avgHighPrice")
        fl = f.get("avgLowPrice")
        hv = f.get("highPriceVolume") or 0
        lv = f.get("lowPriceVolume") or 0

        if not all(positive(x) for x in [fh, fl, hv, lv]):
            rejected["missing_two_sided_volume"] += 1
            continue
        if min(hv, lv) < (2 if equipment else 10):
            rejected["thin_two_sided_volume"] += 1
            continue

        if high < fh * 0.98 and low < fl * 0.98:
            rejected["falling_since_five_minute_window"] += 1
            continue

        if high <= low or fh <= fl:
            rejected["inconsistent_spread"] += 1
            continue

        if abs(high - fh) / fh > 0.05:
            rejected["unstable_sell_price"] += 1
            continue

        if abs(low - fl) / fl > 0.05:
            rejected["unstable_buy_price"] += 1
            continue

        evaluated += 1
        item_mode = mode
        hourly = None
        hh = hl = None

        buy = math.ceil(max(low, fl))
        sell = math.floor(min(high, fh))

        if hour_ok:
            hh = h.get("avgHighPrice")
            hl = h.get("avgLowPrice")
            hhv = h.get("highPriceVolume") or 0
            hlv = h.get("lowPriceVolume") or 0

            if all(positive(x) for x in [hh, hl, hhv, hlv]):
                if fh < hh * 0.97 and fl < hl * 0.97:
                    rejected["falling_against_hour"] += 1
                    continue
                if hh <= hl:
                    rejected["hourly_inconsistent"] += 1
                    continue

                if abs(fh - hh) / hh > 0.10:
                    rejected["hourly_price_instability"] += 1
                    continue

                if abs(fl - hl) / hl > 0.10:
                    rejected["hourly_price_instability"] += 1
                    continue

                buy = max(buy, math.ceil(hl))
                sell = min(sell, math.floor(hh))
                hourly = (hhv, hlv)
            else:
                item_mode = "provisional"
                hh = hl = None

        if buy <= 0 or sell <= buy:
            rejected["no_spread"] += 1
            continue

        fee = tax(item_id, sell)
        net = sell - buy - fee

        if net <= 0:
            rejected["no_net_profit"] += 1
            continue

        roi = net / buy * 100
        volume = min(hv, lv)
        limit = item.get("limit") or 0

        if limit <= 0:
            rejected["unknown_buy_limit"] += 1
            continue

        if equipment and (not hourly or min(hourly) < 12):
            rejected["equipment_needs_two_sided_hour"] += 1
            continue
        if item_mode == "provisional" and volume < 100:
            rejected["provisional_low_volume"] += 1
            continue

        budget = EQUIPMENT_BUDGET if equipment else 3_000_000

        qty = min(
            limit,
            budget // buy,
            1 if equipment else int(volume * 0.10)
        )

        if qty < 1:
            rejected["insufficient_test_capacity"] += 1
            continue

        profit = qty * net

        cycle_minutes, gp_hour = cycle_model(qty, net, limit, hv, lv, hourly)

        if gp_hour <= 0:
            rejected["low_throughput"] += 1
            continue

        risk = "moderate"

        if volume >= 1000 and roi <= 3:
            risk = "lower_relative_risk"

        if roi > 5 or volume < 100:
            risk = "elevated"

        risk_factor = {
            "lower_relative_risk": 1.0,
            "moderate": 0.7,
            "elevated": 0.35
        }[risk]

        if item_mode == "provisional":
            risk_factor *= 0.5

        deviation = max(abs(high - fh) / fh, abs(low - fl) / fl)
        confidence_score, confidence, deductions = price_confidence(
            equipment, NOW - min(high_time, low_time), volume, hourly, deviation, roi
        )
        if confidence == "blocked":
            rejected["confidence_below_70"] += 1
            continue
        five_mid = (fh + fl) / 2
        hour_mid = (hh + hl) / 2 if hourly else None
        change = (five_mid / hour_mid - 1) * 100 if hour_mid else None

        results.append({
            "id": int(item_id),
            "item": item["name"],
            "market_class": category,
            "validation": item_mode,
            "buy": buy,
            "sell": sell,
            "tax_per_item": fee,
            "tax_exempt": is_tax_exempt(item_id),
            "tax_rate_percent": 0 if is_tax_exempt(item_id) else TAX_REGISTRY["rate_percent"],
            "tax_total": fee * qty,
            "capital_efficiency_per_hour_percent": round(gp_hour / (qty * buy) * 100, 3),
            "net_per_item": net,
            "roi_percent": round(roi, 3),
            "buy_limit": limit,
            "five_min_high_volume": hv,
            "five_min_low_volume": lv,
            "high_trade_age_seconds": NOW - high_time,
            "low_trade_age_seconds": NOW - low_time,
            "high_observed_at_unix": high_time,
            "low_observed_at_unix": low_time,
            "volume_window_start_unix": five.get("timestamp"),
            "source": "OSRS Wiki Prices API v2",
            "confidence": confidence,
            "confidence_score": confidence_score,
            "confidence_deductions": deductions,
            "market_direction": "unknown" if change is None else "falling" if change < -1 else "rising" if change > 1 else "flat",
            "five_vs_hour_mid_change_pct": round(change, 2) if change is not None else None,
            "latest_instant_buy": high,
            "latest_instant_sell": low,
            "five_avg_instant_buy": fh,
            "five_avg_instant_sell": fl,
            "hour_avg_instant_buy": hh,
            "hour_avg_instant_sell": hl,
            "latest_window_deviation_pct": round(deviation * 100, 2),
            "modeled_cycle_minutes": cycle_minutes,
            "hour_high_volume": hourly[0] if hourly else None,
            "hourly_source": hourly_source if hourly else None,
            "hour_low_volume": hourly[1] if hourly else None,
            "test_quantity": qty,
            "test_cost": qty * buy,
            "estimated_profit": profit,
            "modeled_gp_per_hour": gp_hour,
            "risk": risk,
            "score": round(gp_hour * risk_factor, 2)
        })

    results.sort(
        key=lambda x: (x["score"], x["estimated_profit"]),
        reverse=True
    )

    stamp = datetime.now(timezone.utc).isoformat()

    health = {
        "scanned_at": stamp,
        "market_transport": latest.get("transport", "direct_wiki_backup"),
        "validation": mode,
        "mapped_items_screened": len(seen),
        "items_evaluated": evaluated,
        "qualified_opportunities": len(results),
        "download_age_seconds": round(download_age),
        "five_min_timestamp": five.get("timestamp"),
        "five_min_completed_age_seconds": five_age,
        "hour_timestamp": hour.get("timestamp"),
        "hour_completed_age_seconds": hour_age,
        "rejections": dict(rejected)
    }

    save("health.json", health)

    save("opportunities.json", {
        "scanned_at": stamp,
        "validation": mode,
        "total_candidates": len(results),
        "budget_ceiling": 100000000,
        "allocation": ALLOCATION,
        "equipment_classes": equipment_classes,
        "rankings": {
            "equipment": [row for row in results if row["market_class"] != "bulk"][:50],
            "bulk_consumables": [row for row in results if row["market_class"] == "bulk"][:50],
        },
        "opportunities": results[:50]
    })

    print(json.dumps(health, indent=2))

if __name__ == "__main__":
    try:
        scan()
    except Exception as error:
        stamp = datetime.now(timezone.utc).isoformat()

        save("health.json", {
            "scanned_at": stamp,
            "validation": "rejected",
            "error": str(error)
        })

        save("opportunities.json", {
            "scanned_at": stamp,
            "validation": "rejected",
            "opportunities": []
        })

        print("Market validation failed:", error)
