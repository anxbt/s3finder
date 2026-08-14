# S3Finder releases

S3Finder uses versioned Git tags and GitHub Actions to build each operating
system on its native runner. Generated installers are attached to the matching
[GitHub Release](https://github.com/anxbt/s3finder/releases); binary artifacts
are never committed to this folder.

## Published formats

| Operating system | Architectures | Release files | Installation experience |
|---|---|---|---|
| macOS | Intel `x64`, Apple Silicon `arm64` | `.dmg`, `.zip` | Drag the app into Applications, or unpack the ZIP |
| Windows | `x64` | NSIS `.exe` | Per-user installer with optional install directory |
| Linux | `x64` | `.AppImage`, `.deb` | Portable AppImage or Debian/Ubuntu package |

Each release also contains `SHA256SUMS.txt` covering every downloadable binary.

## Creating a release

1. Start from a clean `main` branch and run `npm test`.
2. Update the application version and create its Git tag:

   ```bash
   npm version patch
   ```

   Use `minor` or `major` instead of `patch` when appropriate.

3. Push the version commit and its tag:

   ```bash
   git push origin main --follow-tags
   ```

4. The `Release` workflow builds all three platforms. A `vX.Y.Z` tag must
   exactly match the `package.json` version or the workflow stops before
   packaging.
5. After every platform succeeds, the workflow creates the GitHub Release,
   generates release notes, uploads the installers, and publishes checksums.

Use **Run workflow** in GitHub Actions for a packaging dry run. Manual runs
upload workflow artifacts but intentionally do not publish a GitHub Release.

## Local packaging

```bash
npm run pack          # unpacked app for the current operating system
npm run dist:mac      # DMG + ZIP; run on macOS
npm run dist:win      # NSIS installer; run on Windows
npm run dist:linux    # AppImage + DEB; run on Linux
```

Output is written to `dist/`, which is ignored by Git.

## Signing and notarization

The initial workflow produces unsigned binaries. Users may see macOS Gatekeeper
or Windows SmartScreen warnings until signing is configured.

- macOS needs an Apple Developer ID Application certificate and notarization.
- Windows needs an Authenticode code-signing certificate.
- Linux packages are currently distributed with SHA-256 checksums only.

Signing certificates, passwords, Apple credentials, and tokens must be stored
only in GitHub Actions encrypted secrets. Never commit them, `.env`,
`electron-builder.env`, `.p12`, `.pfx`, or `.pem` files. Once certificates are
available, add the documented electron-builder signing environment variables to
the matching matrix job without changing the release artifact contract.
