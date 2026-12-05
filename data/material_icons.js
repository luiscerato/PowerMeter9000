const materialIconNames = new Set([
    "menu", "menu_open", "home", "bar_chart", "history", "article", "show_chart", "equalizer", "list", "settings",
    "chevron_left", "chevron_right", "arrow_back", "arrow_forward", "arrow_upward", "arrow_downward", "today", "schedule",
    "autorenew", "stop", "fullscreen", "fullscreen_exit", "close", "save", "help", "search", "zoom_in", "open_with", "fit_screen",
    "expand_more", "expand_less", "signal_wifi_0_bar", "signal_wifi_4_bar", "signal_wifi_off", "check_circle", "warning", "error", "info"
]);

// Devuelve un SVG de 24 px del sprite Material; name es un icono permitido y className una clase opcional.
function materialIconSvg(name, className = "") {
    if (!materialIconNames.has(name)) return "";
    const classes = ["materialIcon", className].filter(Boolean).join(" ");
    return '<svg class="' + classes + '" viewBox="0 0 24 24" focusable="false" aria-hidden="true"><use href="#mi-' + name + '"></use></svg>';
}
