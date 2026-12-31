const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Terms are no longer here — Sonalit</title>
<style>
html,body{margin:0;height:100%;background:#0a0a0a;color:#f5f5f5}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:Georgia,"Times New Roman",serif;font-weight:300}
main{max-width:32rem;padding:2rem;text-align:center}
h1{font-size:2.25rem;font-weight:300;letter-spacing:-0.02em;margin:0 0 1rem}
p{margin:0;color:#a0a0a0;font-family:system-ui,sans-serif;font-size:0.95rem;line-height:1.6}
a{color:#f5f5f5;text-decoration:underline;text-underline-offset:4px;display:inline-block;padding:.8rem 0;margin:-.8rem 0}
</style>
</head>
<body><main><h1>This page is gone.</h1><p>The terms page has been retired. <a href="https://sonalit.io/">Return to Sonalit</a> or read our <a href="https://sonalit.io/privacy">privacy policy</a>.</p></main></body>
</html>`;

/** Retired public routes answer 410 Gone rather than falling through to the app. */
export function GET() {
  return new Response(HTML, {
    status: 410,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Robots-Tag": "noindex",
    },
  });
}
