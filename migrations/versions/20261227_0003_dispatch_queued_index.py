"""Align dispatch queue time lookup with ORM metadata."""

from alembic import op

revision = "20261227_0003"
down_revision = "20260302_0002"


def upgrade() -> None:
    """Index dispatches ordered by queue time across all statuses."""
    op.create_index(
        "ix_execution_dispatches_queued_at",
        "execution_dispatches",
        ["queued_at"],
        if_not_exists=True,
    )


def downgrade() -> None:
    """Remove the standalone queue time index."""
    op.drop_index(
        "ix_execution_dispatches_queued_at", table_name="execution_dispatches", if_exists=True
    )
