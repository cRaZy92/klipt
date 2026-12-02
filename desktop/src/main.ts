import { mount } from "svelte";
import App from "./App.svelte";
import { api } from "./lib/api";
import { setLang } from "./lib/i18n.svelte";
// The heading font is bundled: the webview's CSP only loads fonts from the app itself.
import "@fontsource-variable/bricolage-grotesque/wght.css";
import "./app.css";
import "./looks.css";

// The language first, so the first screen is already in it.
const language = await api.appLanguage().catch(() => "en");
setLang(language);

const app = mount(App, { target: document.getElementById("app")! });

export default app;
