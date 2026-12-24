# Teamfight Damage — Feature Overview

A Pengu Loader plugin that shows champion damage dealt in a **chosen time segment** of any match, right inside the League of Legends client, plus ping and spell-cast statistics. Works in modes the public Riot API does not support, such as ARAM Mayhem.

## Features

### 1. Time-segment damage
- A "Teamfight Damage" entry button sits in the empty area on the right side of the match detail page. Clicking it automatically identifies that match (by reading the game ID) and shows the chart — no manual ID entry needed.
- Set start/end minutes to see each player's physical (red), magic (blue), and true (orange) damage to champions in that segment, or switch to damage taken.
- Resolution is 1 minute (timeline frames): entering 41.0–41.5 computes the 41–42 minute frames, and the panel shows the actual computed range.
- Each row shows the champion icon and name, position, player name, and the **items actually held at the end of the segment** — reconstructed from purchase/sell/combine/undo events, not the final build.

### 2. Pings tab
- Per-player counts for all 14 ping types: All In, Command, Push, Retreat, Vision Cleared, Assist Me, Enemy Missing, Enemy Vision, Get Back, Hold, Need Vision, On My Way, and more.
- Official ping icons and colors, with a total per player. Full-game totals.

### 3. Spell Casts tab
- Per-player cast counts for summoner spells (D/F) and Q/W/E/R, with official spell icons. Full-game totals.

### 4. PNG export
- All three tabs (Damage / Pings / Spell Casts) can be exported as a PNG chart for sharing on Discord or elsewhere.

### 5. Languages
- Traditional Chinese, Simplified Chinese, English, Japanese, and Korean.
- Auto-detects the client language; can be switched manually in the panel and the choice is remembered.

## Usage

1. Put the `teamfight-damage` folder into Pengu Loader's plugins folder and restart the client.
2. Open any match's detail page and click the "Teamfight Damage" button on the right.
3. Adjust the start/end minutes and press Query; switch tabs for pings and spell casts.
4. `Ctrl+Shift+D` toggles the panel.

The panel and entry button hide automatically during champ select and in game, and never interfere with chat typing or gameplay.

## Data sources

- Regular modes: the client's local API (LCU) match timeline.
- ARAM Mayhem (KIWI) and similar modes: the LCU timeline carries no damage data, so the plugin queries Riot's SGP service (the backend the client itself uses) for the same match's full timeline and end-of-game statistics. That is what makes segment damage, pings, and spell casts available in these modes.
- Queries happen only on user action; results are cached per match, so changing the time range does not re-query.
- The login token is sent only to official Riot SGP domains and is never logged or shared.

## FAQ

**Why is the time segment limited to minute precision?**
Riot's timeline has one frame per minute and damage is computed from cumulative values, so finer resolution does not exist.

**Why can't pings and spell casts be sliced by time segment?**
They only exist as full-game totals; the timeline contains no ping or cast events.

**Why do the items differ from the end-of-game screen?**
They show what each player held at the end of the queried segment, including components at that moment, with combines and shop undos accounted for.
