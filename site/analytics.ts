import { ANALYTICS } from "../web/static-site";

const page = Bun.file("dist/index.html");
const html = await page.text();
const tracker = `<script defer src="${ANALYTICS}" data-website-id="30f88df2-2ac0-4d47-b039-a25f2faa5f93" data-domains="wakebird.dev" data-exclude-hash="true" data-exclude-search="true"></script>`;
if (!html.includes(tracker)) await page.write(html.replace("</head>", `${tracker}</head>`));
