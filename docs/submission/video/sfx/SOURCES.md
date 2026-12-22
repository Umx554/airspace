# Sound effects: sources and licences

Every sound here is **CC0 (public domain)**: free to use, modify and publish, no attribution required. We credit the authors anyway. There is no music in the video.

| File | Source | Author | Licence | Changes |
|---|---|---|---|---|
| `click.wav` (click_001), `pop.wav` (drop_002), `ping.wav` (glass_001), `blocked.wav` (error_006), `cleared.wav` (confirmation_004), `decide.wav` (question_002), `reveal.wav` (maximize_009), `swell.wav` (select_006) | [Interface Sounds](https://opengameart.org/content/interface-sounds) | Kenney | CC0 | trimmed, levelled, short echo tail on ping/cleared/reveal |
| `whoosh.wav` (swish-7), `whoosh2.wav` (swish-3) | [Swishes sound pack](https://opengameart.org/content/swishes-sound-pack) | (OpenGameArt) | CC0 | slowed to 0.5×/0.6×, filtered, echo tail |
| `keys/key-01…32.wav` (keypress-001…032) | [Keyboard Soundpack #1](https://opengameart.org/content/keyboard-soundpack-1-typing-and-single-keystrokes) | Unicae Games (Cherry KC 1000, Shure SM7B) | CC0 | trimmed, levelled |

All files are 48 kHz mono 16-bit WAV, built from the original downloads with ffmpeg (`silenceremove`, `loudnorm`, `afade`, `aecho`, `asetrate` for the whooshes).
