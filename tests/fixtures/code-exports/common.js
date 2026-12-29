function one() {}
function two() {}
function three() {}
function four() {}
module.exports = { one, renamed: two, run() {} };
exports.x = module.exports.y = three;
class Kept {
  open() {}
}
class Apart {
  open() {}
}
module.exports.Kept = Kept;
