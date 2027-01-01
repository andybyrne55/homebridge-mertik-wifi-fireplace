# Changelog

All notable changes to this project are documented here. This project uses [semantic versioning](https://semver.org).

## [1.0.4]

### Fixed
- **Safety: the fire could light long after it was asked, even after it had been switched off again.** After a WiFi dropout
  the operating system keeps delivering what was sent on a broken connection, for up to a minute or more. The connection is
  now thrown away when a command is given up, so nothing can arrive late. Commands that wait (for an off to finish, or for the
  connection) are given up when the fireplace becomes unreachable, when that off fails, or after 45 seconds.
- **Safety: a scene that switches the fire off and also sets a flame level could light it.** The fire now stays off.
- **Safety: off could be confirmed too early**, in the pause that some ignitions have before the fire lights. During an
  ignition the plugin now waits for real proof, and switches off again if the fire lights after all.
- The shutdown alert was not raised when the connection was lost right after lighting the fire, or when Homebridge restarted
  while it was lit. It also got lost in a restart, and was cleared when the flame only seemed to have gone out.
- Switching the child lock on now also stops an ignition that is still waiting.
- At pilot only, setting a target temperature no longer lights the burner. It is kept for the next time it is switched on.
- A command given while the fireplace cannot be reached is now refused, instead of looking accepted. The same goes for one that
  fails within about 3 seconds. Off is still tried for a while, but the Home app is told that it has not worked yet.
- The alert sensors say "No Response" while the fireplace cannot be reached. Before, they said that all was fine. An alert that
  was already raised stays.
- While a command runs, the tile no longer shows the wanted state if the fireplace cannot be reached.
- The temperature is shown as not known until the fireplace has reported it, instead of 0 °C.
- A new IP address, port or name in the settings keeps the accessory, with its room, scenes and automations. An entry with a
  double address no longer removes the accessory of another fireplace.
- A module that accepts connections but closes them at once is tried ever more slowly, instead of every second.
- A fireplace entry with a mistake keeps its accessory, but that no longer accepts commands that go nowhere.

## [1.0.3]

### Fixed
- The settings page did not show the saved settings of a fireplace, and saving it added empty fireplaces to the config. If
  that happened to you, the log says that an entry was skipped because "ip" is required: remove the extra entries on the
  settings page.

## [1.0.2]

### Fixed
- A flame that goes out by itself (blown out by wind, flame failure) was still shown as lit: the fireplace keeps
  reporting the last flame height and only drops its pilot-flame bit. A pilot-flame bit that stays off for 90 s now
  counts as out: the tile shows off, the log says so, and the plugin sends an off so the fireplace is ready to relight.
  (Shorter drops of that bit after turning the flame down are normal and still ignored.)

## [1.0.1]

### Changed
- No wait before relighting by default (`reigniteWait` 0, was 180 s): a switch-on lights the fire straight away, like
  the handset. The failures that led to the 3-minute wait are now thought to be wind at the flue, not timing.
- With a `reigniteWait` set, a switch-on inside the wait is no longer refused: the tile shows on and the fire lights by
  itself once the wait is over. Switching off cancels it.
- The release workflow is ready for npm trusted publishing (provenance linking each version to its source commit).

## [1.0.0]

First release.

### Added
- On / off, each verified from the fireplace's own status and retried. Off is sent at once, ahead of anything else,
  and is only confirmed when the fireplace reports the fire off.
- Flame height 0–100 % across the fireplace's full usable range, with slider drags coalesced into one command.
- Boost switch (the second, back row of burners; "aux" on the remote); the flame level is restored after a boost change.
- Thermostat control on the heater tile: setting the target temperature switches to thermostat mode. A target set
  while the fire is off is saved and applied at the next switch-on; it never lights the fire.
- Child lock switch: HomeKit and automations cannot light or change the fire; off always works.
- Shutdown alert sensor (contact or leak) that trips only when the fire could not be confirmed off.
- Left-on alert sensor after the fire has been on for a set time (default 4 h), with optional auto-off.
- True state in HomeKit, including changes made on the handset; no flip-back while a command is running.
- Copes with the fireplace's real behaviour: a pause with no pilot signal during ignition, ignition stopping at pilot,
  transient full-flame readings when turning down, and a 3-minute wait needed between off and re-ignition
  (`reigniteWait`).
- "No Response" in HomeKit when the fireplace is unreachable; reconnects with backoff.
- Settings GUI for every option; invalid settings fall back to their defaults with a warning.
