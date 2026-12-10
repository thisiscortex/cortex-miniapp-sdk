// Pinned cua-driver runtime. Mirrors Cortex addons/cua-driver/runtime-descriptor.json
// (descriptorId cua-driver-0.19.3-r2); Cortex's verify script asserts both stay identical.
// Every field below is trusted input to the installer: url + sha256 + byte caps.
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const CUA_DRIVER_DESCRIPTOR = deepFreeze({
  "descriptorId": "cua-driver-0.19.3-r2",
  "productVersion": "0.19.3",
  "upstreamCommit": "a1672e7b11951275ecfba3384264d4530185d0db",
  "targets": {
    "darwin-arm64": {
      "status": "active",
      "minimumOs": "13.0",
      "estimatedDownloadBytes": 64208525,
      "estimatedInstalledBytes": 178831420,
      "artifact": {
        "url": "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.19.3/cua-driver-rs-0.19.3-darwin-arm64.tar.gz",
        "allowedRedirectHosts": [
          "release-assets.githubusercontent.com"
        ],
        "bytes": 64208525,
        "sha256": "4f147affe7015dffdb0faeecb784a72d4ff9808b571a2d888231ae11e7966034",
        "archiveFormat": "tar.gz",
        "archivePolicy": {
          "stripComponents": 1,
          "maxEntries": 32,
          "maxUncompressedBytes": 314572800
        }
      },
      "launchExecutable": "driver/cua-driver",
      "expectedInstalledPaths": [
        "driver/cua-driver",
        "driver/libcua_driver_sdk.dylib",
        "driver/CuaDriver.app/Contents/Info.plist",
        "driver/CuaDriver.app/Contents/MacOS/cua-driver"
      ],
      "probe": {
        "relativeExecutable": "driver/CuaDriver.app/Contents/MacOS/cua-driver",
        "args": [
          "--version"
        ],
        "timeoutMs": 10000
      },
      "driverHost": {
        "kind": "app-bundle",
        "bundleIdentifier": "com.trycua.driver",
        "teamIdentifier": "YCK386LBJ7"
      }
    },
    "darwin-x64": {
      "status": "active",
      "minimumOs": "13.0",
      "estimatedDownloadBytes": 64208538,
      "estimatedInstalledBytes": 178831420,
      "artifact": {
        "url": "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.19.3/cua-driver-rs-0.19.3-darwin-x86_64.tar.gz",
        "allowedRedirectHosts": [
          "release-assets.githubusercontent.com"
        ],
        "bytes": 64208538,
        "sha256": "938e4e4524a7a46f26787710258882398226b7fb9cf69c322b75c807b406f5e7",
        "archiveFormat": "tar.gz",
        "archivePolicy": {
          "stripComponents": 1,
          "maxEntries": 32,
          "maxUncompressedBytes": 314572800
        }
      },
      "launchExecutable": "driver/cua-driver",
      "expectedInstalledPaths": [
        "driver/cua-driver",
        "driver/libcua_driver_sdk.dylib",
        "driver/CuaDriver.app/Contents/Info.plist",
        "driver/CuaDriver.app/Contents/MacOS/cua-driver"
      ],
      "probe": {
        "relativeExecutable": "driver/CuaDriver.app/Contents/MacOS/cua-driver",
        "args": [
          "--version"
        ],
        "timeoutMs": 10000
      },
      "driverHost": {
        "kind": "app-bundle",
        "bundleIdentifier": "com.trycua.driver",
        "teamIdentifier": "YCK386LBJ7"
      }
    },
    "linux-x64": {
      "status": "active",
      "minimumOs": "glibc 2.31",
      "estimatedDownloadBytes": 27248386,
      "estimatedInstalledBytes": 84726153,
      "artifact": {
        "url": "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.19.3/cua-driver-rs-0.19.3-linux-x86_64.tar.gz",
        "allowedRedirectHosts": [
          "release-assets.githubusercontent.com"
        ],
        "bytes": 27248386,
        "sha256": "e3b4777975a76f1dfd1460bc48e8181b12954e6f783b87d54af793e425a3644f",
        "archiveFormat": "tar.gz",
        "archivePolicy": {
          "stripComponents": 1,
          "maxEntries": 24,
          "maxUncompressedBytes": 209715200
        }
      },
      "launchExecutable": "driver/cua-driver",
      "expectedInstalledPaths": [
        "driver/cua-driver",
        "driver/libcua_driver_sdk.so",
        "driver/wayland-helper/install.sh"
      ],
      "probe": {
        "relativeExecutable": "driver/cua-driver",
        "args": [
          "--version"
        ],
        "timeoutMs": 10000
      },
      "driverHost": null
    },
    "win32-x64": {
      "status": "active",
      "minimumOs": "10.0.17763",
      "estimatedDownloadBytes": 26620796,
      "estimatedInstalledBytes": 72714558,
      "artifact": {
        "url": "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.19.3/cua-driver-rs-0.19.3-windows-x86_64.zip",
        "allowedRedirectHosts": [
          "release-assets.githubusercontent.com"
        ],
        "bytes": 26620796,
        "sha256": "e48b0117e343cec2577fc12693c741e094f389f8d4aef91e06284960bb03bce1",
        "archiveFormat": "zip",
        "archivePolicy": {
          "stripComponents": 1,
          "maxEntries": 16,
          "maxUncompressedBytes": 134217728
        }
      },
      "launchExecutable": "driver/cua-driver.exe",
      "expectedInstalledPaths": [
        "driver/cua-driver.exe",
        "driver/cua-driver-uia.exe",
        "driver/cua-cursor-theme.exe",
        "driver/cua_driver_sdk.dll"
      ],
      "probe": {
        "relativeExecutable": "driver/cua-driver.exe",
        "args": [
          "--version"
        ],
        "timeoutMs": 10000
      },
      "driverHost": null
    },
    "win32-arm64": {
      "status": "active",
      "minimumOs": "10.0.17763",
      "estimatedDownloadBytes": 25032236,
      "estimatedInstalledBytes": 62833982,
      "artifact": {
        "url": "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.19.3/cua-driver-rs-0.19.3-windows-arm64.zip",
        "allowedRedirectHosts": [
          "release-assets.githubusercontent.com"
        ],
        "bytes": 25032236,
        "sha256": "693cff4618fdcb6b0ea797e2f5b17eb6291dcea4b62da7bc6b5c373f1aa1852f",
        "archiveFormat": "zip",
        "archivePolicy": {
          "stripComponents": 1,
          "maxEntries": 16,
          "maxUncompressedBytes": 117440512
        }
      },
      "launchExecutable": "driver/cua-driver.exe",
      "expectedInstalledPaths": [
        "driver/cua-driver.exe",
        "driver/cua-driver-uia.exe",
        "driver/cua-cursor-theme.exe",
        "driver/cua_driver_sdk.dll"
      ],
      "probe": {
        "relativeExecutable": "driver/cua-driver.exe",
        "args": [
          "--version"
        ],
        "timeoutMs": 10000
      },
      "driverHost": null
    }
  }
});

export default CUA_DRIVER_DESCRIPTOR;
