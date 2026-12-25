-- OTO-02: an approval a program outside asks for. Additive; nothing writes it while OUTSIDE_APPROVAL_ASKS is off.
ALTER TYPE "ApprovalType" ADD VALUE IF NOT EXISTS 'OUTSIDE_ASK';
