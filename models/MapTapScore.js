module.exports = (sequelize, DataTypes) => {
    return sequelize.define('MapTapScore', {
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
        puzzleDate: {
            // Calendar day of the puzzle (e.g. "July 20")
            type: DataTypes.DATEONLY,
            allowNull: false,
        },
        roundScores: {
            // e.g. [81, 90, 87, 70, 5]
            type: DataTypes.JSON,
            allowNull: false,
            defaultValue: [],
        },
        finalScore: {
            type: DataTypes.INTEGER,
            allowNull: false,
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
                // One score per user per puzzle
                fields: ['userId', 'puzzleDate'],
            },
            {
                fields: ['puzzleDate'],
            },
            {
                fields: ['postedAt'],
            },
        ],
    });
};
