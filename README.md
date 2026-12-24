# Teamfight Damage（團戰傷害查詢）

Pengu Loader plugin that shows champion damage (physical / magic / true) for a chosen time segment of a finished match, inside the League client. Works for ARAM Mayhem and other modes the public Riot API does not support.

在 League 客戶端內查詢特定時間段的對英雄傷害（物理／魔法／真實），支援 ARAM 大混亂等公開 API 不支援的模式。

## Features

- Entry button on the match detail page (right side), or `Ctrl+Shift+D`; the match is detected automatically, no gameId input needed
- Pick any minute range, e.g. `14`–`15`, or `41.0`–`41.5` (frames are 1 minute apart, so this computes frames 41–42)
- Damage dealt to champions or damage taken
- Items shown are those held at the end of the segment, rebuilt from buy/sell events
- Export the chart as PNG
- i18n: 繁體中文 / 简体中文 / English / 日本語 / 한국어, auto-detected from the client locale, switchable in the panel

## Install

1. Unzip and put the `teamfight-damage` folder into your Pengu Loader `plugins` folder, so the path is `plugins/teamfight-damage/index.js`
2. Fully restart the League client (Pengu only loads plugins at startup)
3. Open a match detail page from match history; the button appears on the right side

## How it works

- Recent matches and final scoreboard come from the local LCU API
- Per-minute timeline frames with `damageStats` come from SGP (Riot's internal match-history service), because the LCU timeline is stripped for some modes such as ARAM Mayhem
- The plugin reads your client's entitlements token from LCU and sends it only to Riot's SGP host for your region, the same way the client itself does. One request per match, cached; no polling, no batch scanning
- No data is sent anywhere else

## Notes

- Timeline resolution is 1 minute; the panel shows the actual frame range used
- Segment damage is total champion damage in that window, matching the final scoreboard definition
