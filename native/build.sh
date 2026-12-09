#!/bin/bash
# Builds the native Core Audio / AVFoundation helper used by the HomeCall backend.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
swiftc -O -swift-version 5 \
  -framework CoreAudio -framework AudioToolbox -framework AVFoundation -framework IOKit \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
  -suppress-warnings \
  -o bin/homecall-audio HomeCallAudio.swift
echo "built native/bin/homecall-audio"
