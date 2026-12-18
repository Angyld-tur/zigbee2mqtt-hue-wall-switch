# Hue wall switch modules in Zigbee2MQTT without direct bindings

A [Zigbee2MQTT](https://www.zigbee2mqtt.io/) external extension for the Philips Hue wall switch
module (RDM001, RDM004; Zigbee2MQTT model `929003017102`). It switches and dims lights from the
module's button events instead of a direct binding, which does not work well with newer module
firmware.

## The problem

Bound directly to a light or group, modules with newer firmware (seen with 2.85.x, reported for
earlier 2.x versions too) misbehave:

- **Press twice.** The module sends On or Off from its own memory instead of toggling. Once the
  lights were switched any other way (Home Assistant, the app, another switch), the next press
  repeats the current state and nothing happens.
- **No dimming.** Holding the button sends no level commands to the binding, so the lights do not
  dim. See [Koenkk/zigbee2mqtt#25242](https://github.com/Koenkk/zigbee2mqtt/issues/25242) and
  [Koenkk/zigbee2mqtt#33092](https://github.com/Koenkk/zigbee2mqtt/issues/33092).

A separate problem can make it worse: after an OTA update (and after any reconfigure) Zigbee2MQTT
sets the module's `device_mode` to `single_rocker` while the frontend keeps showing the previous
mode. With push buttons, rocker mode reports every contact change as a click (one press turns into
two clicks) and never reports a hold. A fix is proposed in
[Koenkk/zigbee-herdsman-converters#14197](https://github.com/Koenkk/zigbee-herdsman-converters/pull/14197).
Until it is released, check the mode after updates (see [Setup](#setup)).

## What the extension does

It listens to the module's Hue button notifications and controls the configured light or group
through Zigbee2MQTT's own set handling, based on the light's real state:

- Press while the light is off: on at once.
- Short press while the light is on: off on release.
- Hold: dim. Right after switching on it brightens; otherwise it starts towards the far end of the
  range and alternates when held again within 5 s. Releasing stops.
- Rocker switch: every flip switches.
- Extra clicks from a push button on a module in rocker mode are ignored.

It runs inside Zigbee2MQTT, so the switches keep working while Home Assistant is down. Home
Assistant still sees the module's `action` events if you want to use them in automations.

Switching takes about 0.1 to 0.3 s (off is sent on release so that a hold can dim instead).

## Requirements

- Zigbee2MQTT 2.x with external JS enabled (`advanced.enable_external_js`, on by default).
  Developed and tested with 2.14.1.
- The module paired to Zigbee2MQTT with its default bindings to the Coordinator
  (`manuSpecificPhilips` is the one the extension needs).

## Setup

1. **Set the module's mode** to match the wiring: `single_push_button` for a push button,
   `single_rocker` for a rocker switch (or the dual variants). The module is a sleepy device:
   press the switch, then send the request right away. Publish to
   `zigbee2mqtt/<module>/set`:

   ```json
   {"device_mode": "single_push_button"}
   ```

   To read the mode from the device rather than the cached state, publish `{"device_mode": ""}`
   to `zigbee2mqtt/<module>/get` right after a press. Check it again after an OTA update or a
   reconfigure of the module.

2. **Remove the direct bindings** from the module to the lights or groups (in the frontend:
   the module's *Bind* tab, clusters `genOnOff`, `genLevelCtrl` and `manuSpecificPhilips` towards
   the light or group). Press the switch right before each request. Keep the bindings to the
   Coordinator. Otherwise the lights get both the module's own commands and the extension's.

3. **Configure** `SWITCHES` at the top of `hue-wall-switch.mjs`: module friendly name, button
   number (1, or 1 and 2 in the dual modes), and the friendly name of the light or group:

   ```js
   export const SWITCHES = {
       "hallway-wall-switch": {1: "hallway-lights"},
       "bathroom-wall-switch": {1: {target: "bathroom-ceiling-light", rocker: true}},
   };
   ```

   Use `{target: "...", rocker: true}` for a real rocker switch.

4. **Install** the file, either
   - copy `hue-wall-switch.mjs` to `external_extensions/` in the Zigbee2MQTT data directory and
     restart Zigbee2MQTT, or
   - send it over MQTT, which starts it at once and stores it in that directory:

     ```bash
     jq -Rs '{name: "hue-wall-switch.mjs", code: .}' hue-wall-switch.mjs \
       | mosquitto_pub -h <broker> -t zigbee2mqtt/bridge/request/extension/save -s
     ```

5. **Check the log.** On start the extension logs `hue-wall-switch: handling ...` and warns about
   switch or target names Zigbee2MQTT does not know.

To change the configuration, edit the file and install it again.

## Removing it

Publish `{"name": "hue-wall-switch.mjs"}` to `zigbee2mqtt/bridge/request/extension/remove` (or
delete the file and restart Zigbee2MQTT), then bind the module to the lights again if you want.

## Limitations

- The switches depend on Zigbee2MQTT running; there is no direct binding as a fallback.
- Tested with RDM001 modules (firmware 2.85.x and 1.0.5) in `single_push_button` and
  `single_rocker` mode. RDM004 and the dual modes use the same button events but are untested.
- Written against the Zigbee2MQTT 2.14.1 extension interface (`eventBus.onDeviceMessage`,
  `eventBus.emitMQTTMessage`, `state.get`, `zigbee.resolveEntity`). Check it after Zigbee2MQTT
  major updates.

## Development

No dependencies; Node.js 20 or later.

```bash
npm test
```

## License

[MIT](LICENSE)
