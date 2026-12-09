/* Jest resolver shim: gitbeaker/rest package exports are not resolved by Jest 26. */
class Gitlab {
  constructor() {
    this.MergeRequestNotes = {};
    this.MergeRequestDiscussions = {};
    this.Users = {};
    this.MergeRequests = {};
  }
}

module.exports = { Gitlab };
