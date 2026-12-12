// Category icons, drawn here in the house style. No photos of real people and
// no team or brand logos: the category comes from the market's own words.
type Cat = { key: string; hue: number; glyph: string };
const G = {
  chip: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M10 4v3M14 4v3M10 17v3M14 17v3M4 10h3M4 14h3M17 10h3M17 14h3"/>',
  coin: '<circle cx="12" cy="12" r="8"/><path d="M9.5 9.5h4a2 2 0 0 1 0 4h-4m0-4v7m0-3h4.5a2 2 0 0 1 0 4H9.5M11 8v1.5M11 16.5V18"/>',
  snow: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/><path d="m9.5 4.5 2.5 2 2.5-2M9.5 19.5l2.5-2 2.5 2"/>',
  note: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  film: '<rect x="3.5" y="9" width="17" height="11" rx="2"/><path d="m3.5 9 15-4 1 3.5-15 4M8 6.5l2 3.2M13 5.2l2 3.2"/>',
  chart: '<path d="M4 19h16"/><path d="m5 15 4-4 3 3 6-7"/><path d="M15 7h3v3"/>',
  ball: '<circle cx="12" cy="12" r="8.5"/><path d="m12 7.5 3.5 2.6-1.3 4.2H9.8L8.5 10.1z"/><path d="M12 3.5v4M15.5 10.1l4-1.4M14.2 14.3l2.4 3.6M9.8 14.3l-2.4 3.6M8.5 10.1l-4-1.4"/>',
  ballot: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M9 10V5h6v5M10.5 7.5h3"/>',
  block: '<path d="M12 3 20 7.5v9L12 21 4 16.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  spark: '<path d="M12 3c.8 4.6 3.4 7.2 8 8-4.6.8-7.2 3.4-8 8-.8-4.6-3.4-7.2-8-8 4.6-.8 7.2-3.4 8-8z"/>',
};
const CATS: [RegExp, Cat][] = [
  [/nvidia|jensen|microsoft|apple|alphabet|valuable company|\bai\b|chip/i, { key: "Tech", hue: 95, glyph: G.chip }],
  [/bitcoin|\bbtc\b|ether|\beth\b|\bada\b|crypto|solana/i, { key: "Crypto", hue: 38, glyph: G.coin }],
  [/snow|rain|weather|temperature|storm/i, { key: "Weather", hue: 200, glyph: G.snow }],
  [/billboard|hot 100|song|album|grammy|spotify/i, { key: "Music", hue: 330, glyph: G.note }],
  [/box office|film|movie|oscar|netflix/i, { key: "Film", hue: 12, glyph: G.film }],
  [/s&p|nasdaq|dow|stock|inflation|fed\b|rate/i, { key: "Economy", hue: 150, glyph: G.chart }],
  [/premier league|nfl|nba|super bowl|arsenal|world cup|match|champion/i, { key: "Sports", hue: 265, glyph: G.ball }],
  [/election|nominee|president|senate|vote/i, { key: "Politics", hue: 225, glyph: G.ballot }],
  [/cardano|preprod|hackathon|treasury|block/i, { key: "Cardano", hue: 215, glyph: G.block }],
];
export function category(text: string): Cat {
  for (const [re, c] of CATS) if (re.test(text)) return c;
  return { key: "Trending", hue: 80, glyph: G.spark };
}
export function iconTile(text: string, size: "" | "big" = ""): string {
  const c = category(text);
  return `<span class="tile ico ${size}" style="--h:${c.hue}" title="${c.key}"><svg viewBox="0 0 24 24">${c.glyph}</svg></span>`;
}
/** A round avatar for one outcome: initials on a colour taken from the name. */
export function avatar(label: string): string {
  let h = 0; for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const words = label.replace(/[^A-Za-z0-9$ ]/g, "").split(/\s+/).filter(Boolean);
  const ini = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
  return `<span class="av" style="--h:${h}">${ini}</span>`;
}
