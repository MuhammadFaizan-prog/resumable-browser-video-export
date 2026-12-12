# Try a browser restart during export

Make a four-second MP4 with a moving shape and a stereo tone. Stop halfway, reopen the page and see how many frames the browser kept. The example generates everything locally. Turn your volume down before playback if needed.

Use **Node.js 24**, npm, a terminal with `tar`, and a desktop browser with H.264 WebCodecs support and writable site storage. Use a regular browser profile. You need internet access to install dependencies. The example itself needs no account, uploaded media or remote render service.

## 1. Get the example

Choose the starting point that matches what you have. Commands work in PowerShell and in a macOS or Linux terminal. Run each line separately. Stop if a command reports an error.

**Already have the package file?** Open a terminal in the folder containing `resumable-browser-video-export-0.1.0-rc.5.tgz` and go to step 2.

**Have the SDK source?** From the top-level folder containing `src` and `package.json`, run these commands to create the same package file locally.

```sh
npm ci --ignore-scripts
npm run build
npm pack --ignore-scripts
```

**Using the registry?** Once this version is published, run the following in an empty folder to download the archive.

```sh
npm pack --ignore-scripts resumable-browser-video-export@0.1.0-rc.5
```

## 2. Start the local server

Start beside the package file. These commands copy the example into a new folder, install its dependencies and start a server on your computer. If `rve-demo` already exists, use a fresh folder for this walkthrough.

```sh
mkdir rve-demo
tar -xzf resumable-browser-video-export-0.1.0-rc.5.tgz -C rve-demo --strip-components=3 package/examples/browser-export
cd rve-demo
npm install --ignore-scripts ../resumable-browser-video-export-0.1.0-rc.5.tgz mediabunny@1.55.3 @mediabunny/aac-encoder@1.55.3
npm run check
npm run dev -- --port 4175 --strictPort
```

Open [http://127.0.0.1:4175/](http://127.0.0.1:4175/). **Leave the terminal running** while you close and reopen the tab. Keep the address exactly the same. Switching from `127.0.0.1` to `localhost` or changing the port gives the browser a different storage area.

## 3. Save half of the video

1. Select **Check saved progress**. A fresh profile should show **0 frames verified**.
2. Check **Pause after the first saved segment** and select **Export MP4**.
3. Wait for **Continue rendering**. The first 60 frames have been saved. Close the tab without pressing Continue.

## 4. Resume and play the result

1. Reopen [the same page](http://127.0.0.1:4175/) in the same profile. Leave the pause box clear.
2. Select **Check saved progress**. If the first part survived, you should see **60 frames verified**.
3. Select **Resume export**. Expect **60 reused, 60 newly saved**.
4. Select **Download verified MP4**. Wait for your browser to finish, then play `storyboard.mp4`. You should see four seconds of animation and hear a tone.
5. Select **Dismiss result**, then check progress again. All 120 frames can now be available for reuse. Dismissing releases a temporary output file. Your downloaded copy and saved segments remain.

Press **Ctrl+C** in the terminal when finished. To run the demo again, enter the same `rve-demo` folder and repeat the final server command in step 2.

## If you see a different result

| You see | What to do |
| --- | --- |
| 0 frames after reopening | Confirm the exact address and profile, then check again. If no saved parts can be verified, choose **Export MP4** to render again. |
| 120 frames on the first check | A prior run already finished. For a fresh demonstration, start the whole experiment in a new regular profile. |
| Another tab is using this job | Let the other tab finish or stop its attempt before checking again. |
| Storage or media unavailable | Use a regular profile with writable site storage and compatible media support. See [support](../../SUPPORT.md). |
| Port 4175 is busy | If the same demo is already running, return to its terminal. Otherwise pick an unused port for a new experiment and keep it fixed for both visits. |

## Read the code

[app.ts](app.ts) builds the plan, checks saved progress, draws the scene, mixes stereo audio and manages the download. [renderer.mjs](renderer.mjs) encodes each video part. [The integration guide](../../INTEGRATION.md) explains how to replace the synthetic scene with your editor's renderer.

To test a production build, stop the development server first. In the same demo folder run the following commands and repeat the walkthrough in a fresh profile.

```sh
npm run build
npm run preview -- --port 4175 --strictPort
```

Keep the built demo local until you have reviewed the [third-party components](../../THIRD_PARTY_NOTICES.md) in the bundle.
