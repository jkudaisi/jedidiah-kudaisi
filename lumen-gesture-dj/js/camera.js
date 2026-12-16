// Webcam only. It knows nothing about hands, so the picture shows up at once
// and stays up even if hand tracking can't load.

const SAVED = "lumen-camera";

const MESSAGES = {
  insecure: "The camera only works on a secure page. Open this site at its https address.",
  denied:
    "The camera is blocked for this site. Click the camera or lock icon in the address bar, set Camera to Allow, then try again. On Windows, also check Settings > Privacy & security > Camera.",
  dismissed: "The camera prompt was closed. Try again and choose Allow.",
  missing: "No camera was found. Plug one in or turn it on, then try again.",
  busy: "Another app is using the camera. Close Zoom, Teams or OBS, then try again.",
  unknown: "The camera didn't start. Check that it's connected, then try again.",
};

async function explain(error) {
  switch (error?.name) {
    case "NotAllowedError":
    case "SecurityError": {
      const status = await navigator.permissions
        ?.query({ name: "camera" })
        .catch(() => null);
      return status?.state === "denied" ? MESSAGES.denied : MESSAGES.dismissed;
    }
    case "NotFoundError":
    case "OverconstrainedError":
      return MESSAGES.missing;
    case "NotReadableError":
    case "AbortError":
      return MESSAGES.busy;
    case "NotSupportedError":
      return MESSAGES.insecure;
    default:
      return MESSAGES.unknown;
  }
}

export class Camera {
  constructor(video, { onLost }) {
    this.video = video;
    this.onLost = onLost;
    this.stream = null;
  }

  /** Throws an Error whose message is ready to show to the person. */
  async start(deviceId) {
    this.stop();
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new DOMException("No camera access here", "NotSupportedError");
      }
      let saved = null;
      try {
        saved = localStorage.getItem(SAVED);
      } catch {} // storage can be blocked; the default camera is fine then
      const pick = deviceId
        ? { deviceId: { exact: deviceId } }
        : saved
          ? { deviceId: { ideal: saved } }
          : { facingMode: "user" };
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...pick,
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
      });
      this.stream = stream;
      stream.getVideoTracks()[0].addEventListener("ended", () => {
        if (this.stream !== stream) return;
        this.stop();
        this.onLost("The camera was unplugged or turned off.");
      });
      this.video.srcObject = stream;
      await this.video.play();
      if (deviceId) {
        try {
          localStorage.setItem(SAVED, deviceId);
        } catch {}
      }
    } catch (error) {
      console.error(error);
      this.stop();
      throw new Error(await explain(error));
    }
  }

  stop() {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  get deviceId() {
    return this.stream?.getVideoTracks()[0].getSettings().deviceId;
  }

  async list() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "videoinput" && d.deviceId);
  }
}
