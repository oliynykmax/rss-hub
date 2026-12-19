# Android reader verification

Use only a dedicated Android emulator and disposable accounts. Never reset
or sign into a real account just to run tests.

- For a direct Quad9 public subscription, add the hosted URL to Capy Reader's
  Local account and run `bun run test:e2e:capy --serial emulator-5554 --isolated --output /tmp/quad9-direct`.
- For the **synced** reader path, start `bun run test:e2e:serve-sync` on the
  emulator's host. It runs the real reader Worker in Miniflare, bound to local
  loopback, with a fresh copy of the public Quad9 RSS and randomly generated
  dummy credentials. Its only permissible outbound assets are that fixture and its declared official icon.
  In a fresh disposable Capy account, choose **Reader** and enter the
  server URL, fixture username, password printed in the terminal. Refresh
  after signing in, select All, leave Extract Full Content off, then run
  `bun run test:e2e:capy --serial emulator-5554 --isolated --output /tmp/quad9-synced --expect-icon`.
  The same screenshot/OCR/accessibility checks now traverse both the hosted
  feed and the private-reader sanitizer/Google Reader API. Stop the fixture
  process afterward and restore the emulator's disposable Local account if
  needed. No production reader login or personal data is involved.
- Use the actual serial from `adb devices`. The on-device check needs ADB
  and Tesseract; synced icon verification also needs ImageMagick. See `python3 test/e2e/capy_quad9.py --help` for chart-heavy
  article overrides when the default report falls out of the live feed.
- Direct and synced paths are separate acceptance checks. A passing public
  subscription does not prove the synced Google Reader API preserves images.
