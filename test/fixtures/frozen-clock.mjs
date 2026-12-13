const OriginalDate = Date;
const time = OriginalDate.parse(process.env.NEWS_TEST_NOW);
if (!Number.isFinite(time)) throw Error("Invalid test clock");

globalThis.Date = class extends OriginalDate {
  constructor(...args) {
    super(...(args.length ? args : [time]));
  }
  static now() {
    return time;
  }
};
