// Builds the indexes the models declare and drops ones they no longer declare. Use it as a deploy step when the API
// runs with MONGO_AUTO_INDEX=false (no index builds at boot), and once after upgrading to drop indexes that became redundant.
//   node scripts/syncIndexes.js            do it
//   node scripts/syncIndexes.js --dry-run  only list what would change
require("dotenv").config();
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");

const dry = process.argv.includes("--dry-run");

(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });
  const dir = path.join(__dirname, "..", "models");
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const Model = require(path.join(dir, file));
    if (dry) {
      const diff = await Model.diffIndexes();
      console.log(`${Model.modelName}: create [${diff.toCreate.map((i) => i.name ?? JSON.stringify(i)).join(", ")}] drop [${diff.toDrop.join(", ")}]`);
    } else {
      const dropped = await Model.syncIndexes();
      console.log(`${Model.modelName}: synced${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`);
    }
  }
  await mongoose.disconnect();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
