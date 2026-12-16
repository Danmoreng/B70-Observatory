import { berlinMinutes } from '../durable/working-hours.js';

// Leave time for accepted renders to finish and release the card before poweroff.
export const imageAdmissionEnd = 22 * 60 + 55;
export const imageDrainEnd = 22 * 60 + 58;
export const imageClosedMessage =
  'New image jobs close at 22:55 Europe/Berlin. Please retry tomorrow.';

export class ImageAdmissionClosed extends Error {
  readonly statusCode = 409;
  constructor() {
    super(imageClosedMessage);
  }
}

export function assertImageAdmission(now = new Date()) {
  if (berlinMinutes(now) >= imageAdmissionEnd) throw new ImageAdmissionClosed();
}

export function imageTimeoutMs(now = new Date()) {
  const remaining =
    (imageDrainEnd - berlinMinutes(now)) * 60000 - now.getSeconds() * 1000 - now.getMilliseconds();
  return Math.max(1, Math.min(35 * 60000, remaining));
}
