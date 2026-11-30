-- The first matcher rejected partial albums (one track of a bigger record), which is most of a
-- typical library. Give every album it gave up on another try with the relaxed rule.
UPDATE `albums` SET `mb_status` = 'pending', `mb_attempted_at` = NULL WHERE `mb_status` = 'nomatch';
