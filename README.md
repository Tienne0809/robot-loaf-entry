# Loaf Achieved

[![make.fun](https://make.fun/badge/u-bryanphan-loaf-achieved-a-flour-dusted-robot-s-fd7d35c7.svg)](https://make.fun/bounty/u-bryanphan-loaf-achieved-a-flour-dusted-robot-s-fd7d35c7)
[![rank](https://make.fun/badge/u-bryanphan-loaf-achieved-a-flour-dusted-robot-s-fd7d35c7/Tienne0809/robot-loaf-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-loaf-achieved-a-flour-dusted-robot-s-fd7d35c7)
[![reward](https://make.fun/badge/u-bryanphan-loaf-achieved-a-flour-dusted-robot-s-fd7d35c7/Tienne0809/robot-loaf-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-loaf-achieved-a-flour-dusted-robot-s-fd7d35c7)

A small deterministic program that draws a flour-dusted robot
triumphantly lifting a golden loaf — banner and all — and writes it
as `entry.png` (1024×1024). The picture is generated entirely in
code: a signed-distance rasterizer over an RGBA buffer plus a
hand-rolled PNG encoder. No image assets, no input files, no network.

## Run

```sh
bun main.ts
```

This writes the picture to `/output/entry.png`. If `/output` is not
writable, it falls back to `./output/entry.png`. The output is
deterministic: identical bytes on every run.

## License

MIT — see [LICENSE](LICENSE).
