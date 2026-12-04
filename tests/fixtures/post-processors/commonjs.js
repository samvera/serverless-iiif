// A post-processor shaped the way one would ship in a layer.
module.exports = {
  init(config) {
    module.exports.config = config;
  },
  postProcess({ body }) {
    return { body: Buffer.concat([body, Buffer.from(" [from file]")]) };
  },
};
