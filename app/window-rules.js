// What holds for windows on every desktop (arrange.js, compositor.js).
module.exports = {
  GONE: "That window is gone.",
  // A private window is listed without its title.
  PRIVATE:
    /\b(?:incognito|inprivate|private (?:browsing|window|tab))\b|\(private\)/i,
};
