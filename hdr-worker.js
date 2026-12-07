importScripts('hdr-core.js');

self.onmessage = (e) => {
  const { images, width, height, align } = e.data;
  try {
    const progress = (stage, p) => self.postMessage({ type: 'progress', stage, p });
    const res = HDR.process(images, width, height, { align }, progress);
    self.postMessage({ type: 'done', data: res.data, width, height, shifts: res.shifts }, [res.data.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
