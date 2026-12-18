// One row per /doesrynbill use (DoesRynBill only keeps per-user totals); createdAt is the attempt time
module.exports = (sequelize, DataTypes) => {
    return sequelize.define('DoesRynBillAttempt', {
        user_id: DataTypes.STRING,
        username: DataTypes.STRING,
        bill_number: DataTypes.INTEGER,
        guess: DataTypes.INTEGER,
        rolled: DataTypes.INTEGER,
        hours: DataTypes.DECIMAL,
        billed: DataTypes.BOOLEAN,
    }, {
        updatedAt: false,
        indexes: [{ fields: ['user_id', 'createdAt'] }],
    });
};
