'use strict';

const apiConst = require('../api3/const.json');

const fields = ['isReadOnly', 'readOnly', 'readonly'];

function isReadOnly (doc) {
  return Boolean(doc && fields.some(field => doc[field] === true));
}

function readOnlyClause () {
  return { $or: fields.map(field => ({ [field]: true })) };
}

function writableClause () {
  return Object.fromEntries(fields.map(field => [field, { $ne: true }]));
}

module.exports = {
  isReadOnly,
  readOnlyClause,
  writableClause,
  READ_ONLY_MESSAGE: apiConst.MSG.HTTP_422_READONLY_MODIFICATION
};
