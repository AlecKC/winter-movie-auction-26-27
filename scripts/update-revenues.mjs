import fs from "node:fs/promises";
import * as cheerio from "cheerio";

const DATA_PATH = "data/movies.json";
const HISTORY_PATH = "data/history.json";
const REQUEST_HEADERS = {
  "user-agent": "movie-auction-tracker/1.0 (+https://github.com/)"
};

function parseMoney(value) {
  const normalized = String(value || "").replace(/\u00a0/g, " ");
  const match = normalized.match(/-?\$?[\d,]+/);
  return match ? Number(match[0].replace(/[$,]/g, "")) : null;
}

async function parseDataTables(url) {
  const response = await fetch(url, { headers: REQUEST_HEADERS });

  if (!response.ok) {
    throw new Error(`${url}: ${response.status} ${response.statusText}`);
  }

  const html = await response.text();
  const $ = cheerio.load(html);
  const data = [];

  $("table").each((_, table) => {
    const rows = $(table).find("tr").toArray();
    const headerIndex = rows.findIndex((row) => {
      const headers = $(row)
        .find("th,td")
        .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim().toLowerCase())
        .get();
      return headers.includes("date") && headers.includes("daily") && headers.some((header) => header.startsWith("to date"));
    });

    if (headerIndex < 0) return;

    const headers = $(rows[headerIndex])
      .find("th,td")
      .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim().toLowerCase())
      .get();
    const dateIndex = headers.indexOf("date");
    const dailyIndex = headers.indexOf("daily");
    const toDateIndex = headers.findIndex((header) => header.startsWith("to date"));

    for (const row of rows.slice(headerIndex + 1)) {
      const cells = $(row)
        .find("td,th")
        .map((_, cell) => $(cell).text().replace(/\s+/g, " ").trim())
        .get();

      if (cells.length <= Math.max(dateIndex, dailyIndex, toDateIndex)) continue;
      data.push({
        date: cells[dateIndex],
        daily: cells[dailyIndex],
        toDate: cells[toDateIndex]
      });
    }
  });

  return data.filter((row) => row.date && row.toDate);
}

function domesticGross(movie) {
  return Number(movie.domesticGross ?? movie.domesticgross ?? 0);
}

function revenueUrl(movie) {
  return movie.revenueUrl || movie.revenueurl || "";
}

function normalizeTableDate(value, fallbackYear) {
  const text = String(value || "").trim();

  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return text;
  }

  const monthDayYear = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (monthDayYear) {
    const [, month, day, yearText] = monthDayYear;
    const year = yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const monthDay = text.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (monthDay) {
    const [, month, day] = monthDay;
    return `${fallbackYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const parsed = new Date(`${text} ${fallbackYear}`);
  if (!Number.isNaN(parsed.valueOf())) {
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
  }

  return null;
}

function releaseYear(movie) {
  return Number(String(movie.releaseDate || "").slice(0, 4)) || new Date().getFullYear();
}

function rowsToRevenue(movie, rows) {
  const fallbackYear = releaseYear(movie);
  const history = {};
  const domesticDaily = [];

  for (const row of rows) {
    const date = normalizeTableDate(row.date, fallbackYear);
    const daily = parseMoney(row.daily);
    const cumulative = parseMoney(row.toDate);

    if (!date || date < REVENUE_START || date > REVENUE_CUTOFF) continue;
    if (cumulative !== null) history[date] = cumulative;
    if (daily !== null) domesticDaily.push({ date, value: daily });
  }

  return {
    history: Object.fromEntries(Object.entries(history).sort(([a], [b]) => a.localeCompare(b))),
    domesticDaily: domesticDaily.sort((a, b) => a.date.localeCompare(b.date))
  };
}

async function fetchMovieHistory(movie) {
  const url = revenueUrl(movie);
  if (!url) return null;

  const parsedUrl = new URL(url);
  let dailyUrl = url;

  if (parsedUrl.hostname.endsWith("boxofficemojo.com") && parsedUrl.pathname.includes("/title/")) {
    const response = await fetch(url, { headers: REQUEST_HEADERS });
    if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);

    const $ = cheerio.load(await response.text());
    const domesticReleaseLink = $('a[href^="/release/"]')
      .filter((_, link) => /^Domestic(?:\b|\s*\()/i.test($(link).text().trim()))
      .first();
    const domesticTable = $("h3")
      .filter((_, heading) => /^Domestic\b/i.test($(heading).text().trim()))
      .first()
      .next("table");
    const releasePath = domesticReleaseLink.attr("href")
      || domesticTable.find('a[href^="/release/"]').first().attr("href");
    if (!releasePath) return null;
    dailyUrl = new URL(releasePath, parsedUrl.origin).toString();
  }

  return rowsToRevenue(movie, await parseDataTables(dailyUrl));
}

const data = JSON.parse(await fs.readFile(DATA_PATH, "utf8"));
const PLAYERS = data.players || ["Alec", "Alex", "John", "Jordan", "Cole", "Daniel", "Brett"];
const REVENUE_START = data.seasonStart || "0000-01-01";
const REVENUE_CUTOFF = data.seasonEnd || "2026-09-07";
const today = new Date().toISOString().slice(0, 10);

if (today < REVENUE_START) {
  console.log(`Revenue tracking starts on ${REVENUE_START}; no revenues were fetched.`);
  process.exit(0);
}

if (today > REVENUE_CUTOFF) {
  const cappedCount = capStoredRevenue(data);

  if (cappedCount > 0) {
    data.lastUpdated = `${REVENUE_CUTOFF}T23:59:59.999Z`;
  }

  await fs.writeFile(DATA_PATH, `${JSON.stringify(data, null, 2)}\n`);
  await rebuildHistorySnapshots(data);
  console.log(`Revenue updates ended on ${REVENUE_CUTOFF}; no revenues were fetched.`);
  process.exit(0);
}

let updatedCount = 0;

for (const movie of data.movies) {
  const previousGross = domesticGross(movie);
  const revenue = await fetchMovieHistory(movie);

  if (!revenue || !Object.keys(revenue.history).length) {
    movie.dailychange = 0;
    continue;
  }

  const historyEntries = Object.entries(revenue.history).sort(([a], [b]) => a.localeCompare(b));
  const [latestDate, nextGross] = historyEntries.at(-1);
  const priorEntry = historyEntries.at(-2);
  const priorGross = priorEntry ? priorEntry[1] : previousGross;
  const latestDaily = revenue.domesticDaily.findLast((entry) => entry.date === latestDate);

  movie.domesticgross = nextGross;
  movie.dailychange = latestDaily?.value ?? nextGross - priorGross;
  movie.source = new URL(revenueUrl(movie)).hostname.replace(/^www\./, "");
  movie.history = revenue.history;
  movie.domesticDaily = revenue.domesticDaily;
  movie.lastRevenueDate = latestDate;
  updatedCount += 1;
}

data.lastUpdated = new Date().toISOString();

await fs.writeFile(DATA_PATH, `${JSON.stringify(data, null, 2)}\n`);
await rebuildHistorySnapshots(data);
console.log(`Updated ${updatedCount} movie revenues.`);

function capStoredRevenue(data) {
  let cappedCount = 0;

  for (const movie of data.movies) {
    const entries = Object.entries(movie.history || {});
    const cappedHistory = Object.fromEntries(entries.filter(([date]) => date <= REVENUE_CUTOFF));

    if (entries.length === Object.keys(cappedHistory).length) continue;

    movie.history = cappedHistory;
    const historyEntries = Object.entries(cappedHistory).sort(([a], [b]) => a.localeCompare(b));

    if (historyEntries.length) {
      const [latestDate, latestGross] = historyEntries.at(-1);
      const priorGross = historyEntries.at(-2)?.[1] ?? 0;
      movie.domesticgross = latestGross;
      movie.dailychange = latestGross - priorGross;
      movie.lastRevenueDate = latestDate;
    } else {
      movie.domesticgross = 0;
      movie.dailychange = 0;
      delete movie.lastRevenueDate;
    }

    cappedCount += 1;
  }

  return cappedCount;
}

async function rebuildHistorySnapshots(data) {
  const dates = new Set();

  for (const movie of data.movies) {
    for (const date of Object.keys(movie.history || {})) {
      dates.add(date);
    }
  }

  // Box Office Mojo may not publish a row on a holiday. Preserve the final
  // eligible day by carrying forward the most recent totals into this snapshot.
  dates.add(REVENUE_CUTOFF);

  const runningMovieTotals = Object.fromEntries(data.movies.map((movie) => [movie.id, 0]));
  const snapshots = [...dates].sort().map((date) => {
    const players = Object.fromEntries(PLAYERS.map((player) => [player, 0]));
    const movies = {};

    for (const movie of data.movies) {
      if (movie.history && date in movie.history) {
        runningMovieTotals[movie.id] = Number(movie.history[date] || 0);
      }

      const gross = runningMovieTotals[movie.id] || 0;
      const owner = movie.owner || "Unassigned";
      movies[movie.id] = gross;

      if (owner in players) {
        players[owner] += gross;
      }
    }

    return {
      date,
      players,
      movies,
      total: Object.values(players).reduce((sum, value) => sum + value, 0)
    };
  });

  await fs.writeFile(HISTORY_PATH, `${JSON.stringify({ snapshots }, null, 2)}\n`);
}
