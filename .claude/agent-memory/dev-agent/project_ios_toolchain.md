---
name: ios-toolchain-on-intel-host
description: How the iOS build/E2E toolchain was made to work on the Intel 8 GB Mac (2026-12-08): no brew cocoapods, gem pins on system ruby (now rbenv 3.3), applesimutils tap untrusted, DEVELOPER_DIR, hermes checksum noise in Podfile.lock
metadata:
  type: project
---

Intel macOS is Homebrew Tier 3: `brew install cocoapods` built z3/llvm/rust/ruby from source (hours) and upgraded `llhttp` 9.4.3 -> 9.5.0, which broke Homebrew `node` (dyld: libllhttp.9.4.dylib). Rolled back on 2026-12-08: `brew unlink llhttp`, `rm -rf Cellar/llhttp/9.5.0`, `brew link llhttp`; orphan libgit2/libssh2/libyaml uninstalled. Any future `brew install` may try the llhttp upgrade again (set HOMEBREW_NO_INSTALL_UPGRADE=1, watch for it).

CocoaPods that worked: system ruby 2.6, `GEM_HOME=<scratchpad>/gems gem install` with pins nap 1.1.0, ffi 1.16.3 `--platform ruby`, activesupport 6.1.7.10 (+ zeitwerk 2.6.18, minitest 5.15.0, i18n 1.14.7, tzinfo 2.0.6), concurrent-ruby 1.3.4 only (1.3.5+ breaks AS 6.1 Logger), then cocoapods 1.16.2 `--conservative`; native gem builds need the CLT SDK (unset DEVELOPER_DIR). `pod install` needs DEVELOPER_DIR=Xcode, LANG=en_US.UTF-8 and `RUBYOPT=-r<polyfill>` adding Enumerable#filter_map, or Expo's precompiled-modules config fails to load and the Podfile.lock differs.

`brew install applesimutils` is refused: tap wix/brew is untrusted (`brew trust` is the user's call). Detox ran with a scratchpad node shim `applesimutils` (only `--version`, `--list`, `--clearKeychain` via simctl; location permissions go through simctl privacy anyway).

Update 2026-12-17: rbenv Ruby 3.3 + CocoaPods 1.17.0 now works (`eval "$(~/.rbenv/bin/rbenv init - bash)"`, DEVELOPER_DIR=Xcode); a fresh `pod install` in a worktree takes ~4 min and only rewrites the `hermes-engine` SPEC CHECKSUM in Podfile.lock (environment noise, not a dependency change): revert it unless pods really changed. A JS-only Expo module that `expo` already pulls in (e.g. expo-file-system) is already in Podfile.lock; declaring it changes nothing native.

**Why:** cost an hour and briefly broke node for the whole machine.
**How to apply:** for iOS work, check `pod --version` and node health first; reuse the gem approach if the scratchpad gems are gone; never let brew build llvm. See [[worktree-install-and-browsers]], [[ios-e2e-quirks]].
