import _ from "underscore";
import db from "../lib/db.js";

// Builds an object representation of a row in the DB `commit_statuses`
// table from an instance of the Status model
class DBStatus {
  constructor(status) {
    const statusData = status.data;
    this.data = {
      repo: statusData.repo,
      commit: statusData.sha,
      state: statusData.state,
      description: statusData.description,
      log_url: statusData.target_url,
      context: statusData.context,
      started_at: statusData.started_at,
      completed_at: statusData.completed_at,
    };
  }

  save() {
    const statusData = this.data;
    const q_update = "REPLACE INTO commit_statuses SET ?";
    return db.query(q_update, statusData);
  }

  /**
   * Save a status that a refresh read. The run may have finished since, and its
   * webhook been saved first; nothing would correct an unfinished status written
   * over that, so the finished one stays. `log_url` tells runs apart: a re-run
   * has its own, and still replaces the run before it.
   */
  saveFromRefresh() {
    if (this.data.completed_at) {
      return this.save();
    }
    const finished =
      "`completed_at` IS NOT NULL AND `log_url` = VALUES(`log_url`)";
    // Assignments run left to right, so completed_at goes first: once it's
    // replaced with NULL, `finished` is false for the columns after it.
    const updates = ["completed_at", "state", "description", "log_url", "started_at"]
      .map((c) => `\`${c}\` = IF(${finished}, \`${c}\`, VALUES(\`${c}\`))`)
      .join(", ");
    return db.query(
      `INSERT INTO commit_statuses SET ? ON DUPLICATE KEY UPDATE ${updates}`,
      this.data
    );
  }

  toObject() {
    return _.extend({}, this.data);
  }
}

export default DBStatus;
