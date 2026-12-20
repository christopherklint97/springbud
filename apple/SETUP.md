# Apple apps: one-time setup for TestFlight

Builds, tests and TestFlight uploads all run in GitHub Actions (`.github/workflows/apple.yml`) on
GitHub's macOS runners; you don't need a Mac. Until the four secrets below exist, the
**Apple · TestFlight** job reports success and skips the upload with a notice.

You need a paid Apple Developer Program membership. Allow a day or two for enrollment.

## 1. Find your team id

developer.apple.com → **Account** → **Membership details** → **Team ID** (10 characters, e.g.
`A1B2C3D4E5`).

## 2. App ids and the app group

Nothing to do by hand: the first CI archive uses automatic signing with the API key
(`xcodebuild -allowProvisioningUpdates`), which registers these identifiers and creates the
distribution certificate and profiles:

| What | Identifier |
| --- | --- |
| iPhone app | `com.christopherklint.springbud` |
| Watch app | `com.christopherklint.springbud.watchkitapp` |
| Widgets, Controls, Live Activity | `com.christopherklint.springbud.widgets` |
| Watch complications | `com.christopherklint.springbud.watchkitapp.widgets` |
| App group (app ↔ widgets) | `group.com.christopherklint.springbud` |

If the archive step fails with a message about the app group, create it once by hand:
**Certificates, Identifiers & Profiles** → **Identifiers** → **+** → **App Groups** →
`group.com.christopherklint.springbud`, then run the workflow again.

Self-hosting under your own name? Set a repository variable with your own reverse-DNS prefix
(`gh variable set SPRINGBUD_BUNDLE_PREFIX --body com.example`) and every identifier above
follows it. For local builds, put `SPRINGBUD_BUNDLE_PREFIX` and `SPRINGBUD_TEAM_ID` in
`apple/Config/Local.xcconfig` (ignored by git).

## 3. Create the app record in App Store Connect

appstoreconnect.apple.com → **Apps** → **+** → **New App**:

- Platform: **iOS** (the watch app ships inside it)
- Name: **Springbud** (must be unique on the App Store; add a word if it is taken)
- Primary language: English (Swedish is included as a localization)
- Bundle ID: `com.christopherklint.springbud`. If it isn't in the list yet, run the workflow once
  (step 6): the archive registers it, and only the upload fails. Then create the record and run
  the workflow again.
- SKU: `springbud`
- User access: Full access

## 4. Create the App Store Connect API key

App Store Connect → **Users and Access** → **Integrations** → **App Store Connect API** →
**Team Keys** → **+**:

- Name: `GitHub Actions`
- Access: **App Manager**

Download the `.p8` file (it can be downloaded only once) and note the **Key ID** and the
**Issuer ID** shown above the list. If the archive later fails with a cloud signing or
certificate permission error, revoke this key and create one with the **Admin** role.

## 5. Add the GitHub secrets

From a clone of the repository. The ids are typed at `gh`'s prompt and the key is read from the
file, so nothing lands in your shell history or process list:

```sh
gh secret set APPLE_TEAM_ID        # paste the team id at the prompt
gh secret set ASC_KEY_ID           # paste the key id
gh secret set ASC_ISSUER_ID        # paste the issuer id
gh secret set ASC_KEY_P8 < ~/Downloads/AuthKey_XXXXXXXXXX.p8
```

Then delete the downloaded `.p8` (or move it to your password manager).

## 6. Upload the first build

Any merge to `main` that touches `apple/` uploads a build. To upload without a change:

```sh
gh workflow run apple.yml --ref main
gh run watch
```

The build number is the workflow's run number. App Store Connect needs 5–30 minutes to process
a build before it shows in TestFlight. The app declares that it uses no non-exempt encryption
(`ITSAppUsesNonExemptEncryption = NO`), so there is no export-compliance question.

## 7. Add testers

App Store Connect → the app → **TestFlight**:

- **Internal testing** (up to 100 people on your team, no review): **+** next to Internal
  Testing → create a group → add yourself and anyone else in **Users and Access**. Enable
  automatic distribution so every new build reaches the group.
- **External testing** (up to 10,000 people by email or public link): the first build of each
  version needs a short beta review. Fill in **Test Information** (contact, what to test) first.

Testers install **TestFlight** from the App Store and accept the invite. The watch app installs
from the iPhone (Watch app → Available Apps), or by itself when automatic app install is on.

## Later: push notifications

The apps post local notifications while they run. Push notifications (APNs) need, in this
order: the **Push Notifications** capability on the iPhone app id, an APNs key (Keys → **+** →
Apple Push Notifications service), and the server sending pushes with that key. The server
already stores each device's push token (`POST /v1/devices/push-token`) and the app already has
the registration seam (`PushRegistration` in the iPhone app), off until the server sends pushes.
