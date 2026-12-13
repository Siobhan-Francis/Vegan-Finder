# 🌱 Plnty: plant-based, wherever you are

Plnty is a web app you can install on your phone. It finds places to eat and shop as a vegan:

- **Eat**: fully vegan places (**100% vegan**) and regular places with **vegan options**, on a map and in a list sorted by distance. You can filter by vegan level, name or cuisine.
- **Shop**: supermarkets, health food and organic stores, plus stores known to sell vegan products.
- **Saved**: places you've starred.
- **Updates**: alerts when a new place appears in your area, a feed of changes (closures, places that stopped offering vegan food), and the data source settings.

## Where the data comes from

| Source | What it adds | Cost |
| --- | --- | --- |
| **OpenStreetMap** (always on) | Places volunteers have tagged `diet:vegan=only` (100% vegan), `yes`/`limited` (vegan options) or `no`; supermarkets, health food and organic stores | Free |
| **Google Maps** (optional) | Google's vegan restaurants plus places found by searches for vegan food, cafés and groceries; star ratings, opening hours, "open now", and **live open, temporarily closed and permanently closed status** | Needs a Google Maps Platform API key (pay-as-you-go, with a monthly free allowance) |

When both sources list the same place (same name, within about 100 m), Plnty shows it once. OpenStreetMap's vegan tags are used, and Google's rating, hours and closure status are added. Each place shows where its information came from.

City and address search uses OpenStreetMap's Nominatim.

### Turning on Google Maps

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project, set up billing, and enable **Maps JavaScript API** and **Places API (New)**.
2. Create an API key and **restrict it** to your website's address (HTTP referrers) and to those two APIs. The key is visible in the browser, as with every web Maps key, so the restriction is what protects it.
3. Either put the key in `config.js` (`googleMapsApiKey: '...'`) so everyone using your site gets Google results, or paste it into the app under **Updates → Data sources**. A key entered in the app is stored only on that device.
4. Set a budget alert in Google Cloud. Each search makes up to five Places requests.

Google rules this app follows:

- **Google Maps Platform terms require Places results shown on a map to be on a Google map.** With a key, Plnty uses a Google map, styled in the same earthy palette. Without one, it uses the free OpenStreetMap/CARTO map and doesn't use Google data at all.
- **Google content isn't stored.** Only Google place IDs are kept (for saved places, alerts and your reports), plus coordinates for at most 30 days in the alert feed. Names, ratings and hours are fetched live each time.

## How information stays up to date

1. **Closures and changes from the sources (for everyone).**
   - **Google** reports **temporarily closed** and **permanently closed** directly, and Plnty shows that straight away.
   - **OpenStreetMap:** each search compares fresh data with what Plnty saw in that area before. A place that disappeared is shown as **"Possibly closed"**, unless Google still lists it as open. A tag change to `diet:vegan=no` is shown as **"No longer vegan"**. Changes from options to fully vegan (or back) are noted too.

   OpenStreetMap changes appear in **Updates → Recent changes**. Closed and changed places are hidden from the list unless you tick *Show closed & no-longer-vegan places*.
2. **Your own reports (instant, on your device).** Every place has an *Is this still right?* section. You can mark it as still open, now 100% vegan, only some options, no longer vegan, or closed, and add a note. You can undo it.
3. **Fixing it for everyone.** Each place links to *edit it on OpenStreetMap* and/or *suggest an edit on Google Maps*. Every Plnty user sees the change on their next search.

## New-place notifications

In **Updates**, turn on *New spot alerts* and pick your area and radius. The first check only records what is already there. After that, any new vegan-friendly place from either source triggers a notification. A place that later gets matched across sources doesn't count as new twice.

When the checks run:

- **Whenever you open Plnty**, and every 30 minutes while it's open.
- **In the background, about twice a day**, when Plnty is installed as an app in Chrome or Edge on Android or desktop.
- **iPhone/Safari** has no background sync. Install Plnty to the Home Screen (iOS 16.4 or later) to allow notifications; checks run when you open the app.

## Running it

It's a static site with no build step:

```bash
npm start            # → http://localhost:8080
```

Geolocation, notifications and installing need **HTTPS** (or `localhost`). Any static host works: GitHub Pages, Netlify, Cloudflare Pages and so on.

## Files

```
├── index.html              app shell
├── config.js               optional Google Maps API key for your deployment
├── css/styles.css          light, earthy design
├── js/shared.js            OpenStreetMap + Google Places fetching, matching, IndexedDB, new-place detection (shared with the service worker)
├── js/maps.js              Google Maps / Leaflet map engines behind one interface
├── js/app.js               list, filters, detail panel, reports, change tracking, alerts, data source settings
├── sw.js                   offline shell, background checks, notification clicks
├── manifest.webmanifest    install as an app
├── icons/                  app icons
├── vendor/leaflet/         Leaflet 1.9.4 (BSD-2-Clause)
└── vendor/fonts/           Inter & Fraunces (SIL OFL 1.1)
```

## Design

A light, earthy interface. The map fills the screen, with soft linen panels floating on top. On phones the results sit in a bottom sheet you can expand or collapse. Headings use Fraunces, a soft serif; body text uses Inter.

| Name | Hex | Used for |
| --- | --- | --- |
| Oat | `#f3eee4` | Background, map backdrop |
| Linen | `#fbf8f2` | Panels |
| Sand / Clay | `#ece4d5` / `#e3d6c2` | Soft fills, tabs |
| Forest | `#2f5a43` | Brand, main buttons, "100% vegan" |
| Sage | `#7d9a64` | "Vegan options" |
| Terracotta | `#c0693e` | Groceries |
| Ochre | `#c4932f` | "New", ratings |
| Brick | `#a4443a` | Closed and warnings |
| Bark / Stone | `#2d2a22` / `#786f60` | Text |
