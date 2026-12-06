package io.silentsuite.sync.ui.settings

enum class SettingsCategory(val route: String) {
    HOME("home"),
    ACCOUNT("account"),
    SYNC("sync"),
    NOTIFICATIONS("notifications"),
    APPEARANCE("appearance"),
    EXPERIMENTAL("experimental"),
    HELP("help"),
    ADVANCED("advanced");

    companion object {
        fun fromRoute(route: String?): SettingsCategory =
            if (route == "privacy-security") ACCOUNT else values().firstOrNull { it.route == route } ?: HOME
    }
}
