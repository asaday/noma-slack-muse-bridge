# Set Up Muse Credentials in a Browser

You need Node.js 24 or later. If the device credentials you want to use (`identity.json`, `pairing.json`, and `sdk_token`) already exist in `.muse-auth/` at the project root, skip this setup and go to the [bridge configuration](../README.md#create-the-bridge-configuration-file). For a new setup, choose a destination directory that does not already exist.

Create a Gadget SDK token on the [official Muse page](https://gadgets.muse.ai/settings/sdk-tokens) for the account the bridge will use, then run the following from `brower_auth/`:

```sh
npm ci --ignore-scripts
npm start -- ../.muse-auth
```

Open the link printed in the terminal in a browser on the same computer. Enter the SDK token and follow the on-screen instructions to verify your identity. The local setup tool sends authentication requests to the Muse API. It does not store passwords or verification codes. Do not share the setup link printed in the terminal.

After successful authentication, the command above saves the device credentials in `.muse-auth/` at the project root. It does not overwrite existing credentials. Do not share saved credentials or commit them to Git.

Next, [configure the bridge](../README.md#create-the-bridge-configuration-file). You do not need to keep the setup tool running.
