// Node 22 versions before 22.12 cannot synchronously require ESM.
exports.renderVideo = options => import('./dist/sdk.mjs').then(api => api.renderVideo(options));
exports.renderImage = options => import('./dist/sdk.mjs').then(api => api.renderImage(options));
exports.validateVideo = options => import('./dist/sdk.mjs').then(api => api.validateVideo(options));
