# AMPLIFY

Speak into a phone or laptop and hear it live through a speaker. A static web page with no build step.

- `index.html`: the page and controls
- `pt-processor.js`: voice processing on the real-time audio thread, with no look-ahead
- `measure.js`: works out the real mic-to-speaker delay from the test chirps

## Getting the lowest delay

- Use a cable to the mixer or speaker. Bluetooth typically adds 100-300 ms that no app can remove.
- Leave Delay on Lowest, then press Test delay with the device near the speaker.
- With a Bluetooth speaker, use the device's own mic, not the speaker's or earbuds' mic.

## Run and test

The mic needs https or localhost:

```bash
python3 -m http.server 8000
```

```bash
node --test tests/processor.test.cjs
```
