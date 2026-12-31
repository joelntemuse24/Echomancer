import { ImageResponse } from "next/og";

export const alt = "Sonalit — document to audiobook";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const INK = "#0a0a0a";
const OFF_WHITE = "#f5f5f5";
const COPPER = "#D97757";

/** The Speaking Page symbol as a standalone SVG for the share card. */
const SYMBOL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="3 -2 70 70" width="220" height="220" fill="none"><g stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path stroke="${OFF_WHITE}" d="M38 35C29 27.5 18 25 5 25v27c13-1 24 2 33 9 9-7 20-10 33-9V25c-13 0-24 2.5-33 10zm0 0v26"/><path stroke="${COPPER}" d="M28 19q10-10 20 0M21 12q17-17 34 0"/></g></svg>`;

const symbolDataUri = `data:image/svg+xml;base64,${Buffer.from(SYMBOL_SVG).toString("base64")}`;

let fontPromise: Promise<ArrayBuffer | null> | null = null;

/** Cormorant Garamond Light (TTF) from Google Fonts; falls back to the built-in font offline. */
function loadDisplayFont(): Promise<ArrayBuffer | null> {
  if (!fontPromise) {
    fontPromise = (async () => {
      try {
        const css = await fetch(
          "https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@300&display=swap",
          { next: { revalidate: 604800 } }
        ).then((res) => res.text());
        const url = /src:\s*url\(([^)]+)\)/.exec(css)?.[1];
        if (!url) return null;
        const data = await fetch(url, { next: { revalidate: 604800 } }).then(
          (res) => res.arrayBuffer()
        );
        return data.byteLength > 0 ? data : null;
      } catch {
        return null;
      }
    })();
  }
  return fontPromise;
}

export default async function OpengraphImage() {
  const font = await loadDisplayFont();
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: INK,
          color: OFF_WHITE,
          padding: "80px",
        }}
      >
        <img src={symbolDataUri} width={190} height={190} alt="" />
        <div
          style={{
            marginTop: 22,
            fontSize: 150,
            lineHeight: 1,
            letterSpacing: "-0.03em",
            fontWeight: 300,
            fontFamily: font ? "Cormorant Garamond" : "serif",
          }}
        >
          Sonalit
        </div>
        <div
          style={{
            marginTop: 34,
            fontSize: 30,
            letterSpacing: "0.02em",
            color: "#a0a0a0",
            fontFamily: "sans-serif",
          }}
        >
          document to audiobook
        </div>
      </div>
    ),
    {
      ...size,
      fonts: font
        ? [{ name: "Cormorant Garamond", data: font, style: "normal", weight: 300 }]
        : undefined,
    }
  );
}
