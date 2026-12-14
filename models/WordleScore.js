module.exports = (sequelize, DataTypes) => {
    return sequelize.define('WordleScore', {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true,
        },
        userId: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        username: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        wordleNumber: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        score: {
            // 1-6 for successful, 7 for X/failed
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        hardMode: {
            type: DataTypes.BOOLEAN,
            defaultValue: false,
        },
        messageId: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        postedAt: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW,
        },
    }, {
        indexes: [
            {
                unique: true,
                // One score per user per Wordle
                fields: ['userId', 'wordleNumber'],
            },
            {
                fields: ['wordleNumber'],
            },
            {
                fields: ['postedAt'],
            },
        ],
    });
};
