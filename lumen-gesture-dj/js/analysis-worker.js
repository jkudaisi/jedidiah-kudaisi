import { analyse, scan } from "./analysis.js";

onmessage = ({ data: { id, left, right, sampleRate, full } }) => {
  try {
    const result = full
      ? analyse(left, right, sampleRate)
      : { wave: scan(left, right, sampleRate) };
    // The samples go back too, so the page never needs a second copy.
    postMessage({ id, ...result, left, right }, [left.buffer, right.buffer]);
  } catch (error) {
    postMessage({ id, error: String(error?.message ?? error) });
  }
};
