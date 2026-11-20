#!/bin/sh

# Xcode Cloud post-clone step for this Capacitor app.
#
# Why this exists: the iOS project's Swift packages point at the Capacitor
# plugins inside node_modules/@capacitor/* (see ios/App/CapApp-SPM/Package.swift),
# and the web build (ios/App/App/public) is gitignored. A fresh Xcode Cloud clone
# has neither, so Swift Package resolution fails before the build even starts
# ("@capacitor/app ... doesn't exist in file system"). Xcode Cloud runs this
# script right after cloning and before dependency resolution, so here we install
# Node, restore the JS deps, build the web app, and sync it into the iOS project.

set -e

echo "▸ Installing Node (not preinstalled on Xcode Cloud images; Homebrew is)…"
# Capacitor CLI 8.x requires Node >= 22, so install the current LTS (22), not 20.
brew install node@22
export PATH="$(brew --prefix node@22)/bin:$PATH"
echo "node $(node -v) / npm $(npm -v)"

# This script lives in ios/App/ci_scripts/. CI_PRIMARY_REPOSITORY_PATH is the
# repository root, where package.json and node_modules belong.
cd "$CI_PRIMARY_REPOSITORY_PATH"
echo "▸ Repo root: $(pwd)"

echo "▸ Installing JS dependencies (restores node_modules/@capacitor/* for SPM)…"
npm ci

echo "▸ Building the web app…"
npm run build

echo "▸ Copying web build + native config into the iOS project…"
# `copy` (not `sync`) so we don't regenerate the committed SPM Package.swift —
# it must stay consistent with the committed Package.resolved that Xcode Cloud
# requires (automatic package resolution is disabled in CI).
npx cap copy ios

# Give each Xcode Cloud archive a UNIQUE, increasing build number so App Store
# Connect never rejects it (duplicate or invalid). Prefer Xcode Cloud's own build
# number (CI_BUILD_NUMBER) but strip it to digits only (it can carry stray/odd
# characters); fall back to a timestamp (yyMMddHHmm) if it's unavailable. Either
# way it's a plain integer, always > the manual builds (1-4) already uploaded.
# Only the ephemeral CI checkout is changed; the committed project is untouched.
BUILD_NO="$(printf '%s' "${CI_BUILD_NUMBER:-}" | tr -cd '0-9')"
[ -z "$BUILD_NO" ] && BUILD_NO="$(date +%y%m%d%H%M)"
echo "Setting CFBundleVersion (CURRENT_PROJECT_VERSION) to $BUILD_NO"
sed -i '' "s/CURRENT_PROJECT_VERSION = [0-9][0-9]*;/CURRENT_PROJECT_VERSION = $BUILD_NO;/g" \
  "$CI_PRIMARY_REPOSITORY_PATH/ios/App/App.xcodeproj/project.pbxproj"
grep -m1 "CURRENT_PROJECT_VERSION" "$CI_PRIMARY_REPOSITORY_PATH/ios/App/App.xcodeproj/project.pbxproj"

echo "✓ Post-clone complete."
