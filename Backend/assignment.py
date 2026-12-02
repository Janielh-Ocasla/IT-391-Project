import os
import uuid  # ADDED (fix 7): random storage filenames
import logging  # ADDED (fix 5): replaces print()
from datetime import datetime, timezone
from supabase import create_client, Client
from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger(__name__)  # ADDED (fix 5)

# ADDED (fix 7): only these image types are ever stored, with a fixed content type
# instead of guessing it from whatever filename the user sent.
ALLOWED_PHOTO_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}


class Assignment:
    """
    Volunteer taking and finishing a task
    """

    def __init__(self):
        self.supabase: Client = create_client(
            os.environ.get("SUPABASE_URL"),
            os.environ.get("SUPABASE_PUBLISHABLE_KEY")
        )

    def is_admin(self, user_id):
        """
        checks whether the user is admin
        Used to restrict admin-only actions like verify photo

        :param user_id: ID of the user to check
        :return: True if user is an admin, False otherwise
        """
        try:
            # get the user's role from profiles
            profile = (
                self.supabase.table("profiles")
                .select("role")
                .eq("id", user_id)
                .single()
                .execute()
            )
            return profile.data["role"] == "admin"
        except Exception:
            logger.exception("Role check failed")  # CHANGED (fix 5)
            return False

    def pick_task(self, user_id, task_id):
        """
        Assigns a task to a volunteer.
        Creates an assignment row and marks the task as in_progress.
        """
        # ==== FIX 6 (CHANGED, revised): same behavior as the original code ====
        # Volunteers have no UPDATE policy on the tasks table, so an approach that
        # claims the task first with an UPDATE would match zero rows and every pick
        # would fail. This method therefore inserts the assignment first, like the
        # original code. The status update at the end is a harmless fallback: row
        # level security ignores it for volunteers.
        # RECOMMENDED (database side, not applied): the unique index
        # one_active_assignment_per_task and the sync_task_status trigger in
        # Supabase/security_hardening.sql. Until they are applied, two volunteers
        # clicking at the same moment can still both be assigned the same task.
        try:
            # make sure the task is still open before picking it
            task = (
                self.supabase.table("tasks")
                .select("status, deleted_at")
                .eq("id", task_id)
                .single()
                .execute()
            )
            if task.data["status"] != "open" or task.data["deleted_at"]:
                logger.info("Pick failed: this task is no longer available.")
                return None
            assignment = (
                self.supabase.table("assignments")
                .insert({
                    "task_id": task_id,
                    "volunteer_id": user_id,
                    "status": "assigned"
                })
                .execute()
            )
            self.supabase.table("tasks") \
                .update({"status": "in_progress"}) \
                .eq("id", task_id) \
                .eq("status", "open") \
                .execute()

            return assignment.data

        except Exception:
            logger.exception("Task assignment failed")  # CHANGED (fix 5)
            return None
        # ==== END FIX 6 ====

    def cancel_task(self, user_id, task_id):
        """
        Cancels a volunteer's assignment.
        Updates assignment status and resets task status.
        """
        try:
            assignment = (
                self.supabase.table("assignments")
                .select("*")
                .eq("task_id", task_id)
                .eq("volunteer_id", user_id)
                .eq("status", "assigned")
                .execute()
            )

            if not assignment.data:
                logger.info("Cancel failed: no assignment found for this user.")  # CHANGED (fix 5)
                return None

            assignment_id = assignment.data[0]["id"]

            self.supabase.table("assignments") \
                .update({
                    "status": "cancelled",
                    "cancelled_at": datetime.now(timezone.utc).isoformat()
                }) \
                .eq("id", assignment_id) \
                .execute()

            self.supabase.table("tasks") \
                .update({"status": "open"}) \
                .eq("id", task_id) \
                .execute()

            return {"message": "Task cancelled"}

        except Exception:
            logger.exception("Task cancel failed")  # CHANGED (fix 5)
            return None

    def upload_photo(self, user_id, task_id, file_path):
        """
        Volunteer uploads the delivery photo as proof.
        Photo can be retaken until submitted
        """
        # NOTE: only one photo is allowed per assignment, so if the volunteer uploads a new photo, it will overwrite the previous one

        try:
            # Find the volunteer's active assignment
            assignment = (
                self.supabase.table("assignments")
                .select("id, status")
                .eq("task_id", task_id)
                .eq("volunteer_id", user_id)
                .eq("status", "assigned")
                .single()
                .execute()
            )

            assignment_id = assignment.data["id"]

            # ==== SECURITY FIX 7 (CHANGED): don't trust the user's filename ====
            # OLD: the user-supplied filename was put into the storage path and
            #      the content type was guessed from it.
            # NEW: only a whitelisted extension is kept; the name itself is a
            #      random UUID and the content type comes from a fixed map.
            ext = os.path.splitext(os.path.basename(file_path))[1].lower()
            content_type = ALLOWED_PHOTO_TYPES.get(ext)
            if content_type is None:
                logger.warning("Photo upload rejected: unsupported file type")
                return None

            photo_path = f"{user_id}/{assignment_id}/{uuid.uuid4().hex}{ext}"
            # ==== END FIX 7 ====

            # Upload the photo to Supabase Storage
            with open(file_path, "rb") as photo:
                self.supabase.storage.from_("task-photo").upload(
                    path=photo_path,
                    file=photo,
                    file_options={"content-type": content_type}
                )

            # Save the photo path in the assignment
            self.supabase.table("assignments").update({
                "photo_path": photo_path
            }).eq("id", assignment_id).execute()

            return photo_path

        except Exception:
            logger.exception("Photo upload failed")  # CHANGED (fix 5)
            return None

    def submit_task(self, user_id, task_id):
        """
        Volunteer presses submit to say the delivery is done.
        Only works if a photo was uploaded first.
        """
        try:
            # Find the volunteer's active assignment
            assignment = (
                self.supabase.table("assignments")
                .select("id, photo_path")
                .eq("task_id", task_id)
                .eq("volunteer_id", user_id)
                .eq("status", "assigned")
                .single()
                .execute()
            )

            # Check that a photo was uploaded
            if not assignment.data["photo_path"]:
                logger.info("Submit failed: upload a photo first.")  # CHANGED (fix 5)
                return None

            # Update the assignment status to submitted and record the submission time
            result = (
                self.supabase.table("assignments")
                .update({
                    "status": "submitted",
                    "submitted_at": datetime.now(
                        timezone.utc
                    ).isoformat()
                })
                .eq("id", assignment.data["id"])
                .execute()
            )
            # Return the updated assignment data
            return result.data

        except Exception:
            logger.exception("Task submission failed")  # CHANGED (fix 5)
            return None

    def verify_delivery(self, admin_id, assignment_id, approved):
        """
        Admin will check the photo and verify whether the task was complete or not
        """
        # NOTE: set status to "completed", since service_history method filters on this word
        try:
            # Check if the user is an admin for verification
            if not self.is_admin(admin_id):
                logger.warning("Verification failed: admin access required.")  # CHANGED (fix 5)
                return None

            # Check if the assignment is in submitted status
            assignment = (
                # find the assignment using its ID and get the details
                self.supabase.table("assignments")
                .select("id, task_id, status")
                .eq("id", assignment_id)
                .eq("status", "submitted")
                .single()
                .execute()
            )

            task_id = assignment.data["task_id"]

            if approved:
                # Admin marks the task as completed
                new_status = "completed"
            else:
                # Rejected tasks are sent back to assigned for volunteer to resubmit
                new_status = "assigned"

            # update the status, who reviewed it, and the review timestamp
            update_fields = {
                "status": new_status,
                "reviewed_by": admin_id,
                "reviewed_at": datetime.now(
                    timezone.utc
                ).isoformat(),
                "submitted_at": None if not approved else
                    datetime.now(timezone.utc).isoformat()
            }
            # ==== FIX 8 (CHANGED, logic): on rejection clear the old photo ====
            # OLD: after a rejection the old photo_path stayed set, so the
            # volunteer could re-submit the same rejected photo without
            # uploading a new one.
            if not approved:
                update_fields["photo_path"] = None
            # ==== END FIX 8 ====

            result = (
                self.supabase.table("assignments")
                .update(update_fields)
                .eq("id", assignment_id)
                .execute()
            )

            # Mark the task completed only when approved
            if approved:
                self.supabase.table("tasks").update({
                    "status": "completed"
                }).eq("id", task_id).execute()

            return result.data

        except Exception:
            logger.exception("Delivery verification failed")  # CHANGED (fix 5)
            return None

    def track_task_status(self, user_id):
        """
        Volunteer can see their own status, while admin can see everyone's.
        """
        try:
            # check if the user is an admin
            admin = self.is_admin(user_id)

            query = (
                # see all assignments with task details (title and status)
                self.supabase.table("assignments")
                .select("*, tasks(title, status)")
            )

            # volunteers can only see their own assignments
            if not admin:
                query = query.eq("volunteer_id", user_id)

            result = query.execute()
            return result.data

        except Exception:
            logger.exception("Task status lookup failed")  # CHANGED (fix 5)
            return None

    # ==== ADDED (admin review panel): deliveries waiting for an admin ====
    def list_submitted(self, admin_id):
        """
        Admin only. Returns submitted deliveries (oldest first) with the task
        title and the volunteer's name, so an admin can review them.
        """
        try:
            if not self.is_admin(admin_id):
                logger.warning("Submitted list denied: admin access required.")
                return None

            rows = (
                self.supabase.table("assignments")
                .select("id, task_id, volunteer_id, submitted_at, photo_path, tasks(title)")
                .eq("status", "submitted")
                .order("submitted_at")
                .execute()
            ).data or []

            names = {}
            volunteer_ids = list({row["volunteer_id"] for row in rows})
            if volunteer_ids:
                people = (
                    self.supabase.table("profiles")
                    .select("id, first_name, last_name, email")
                    .in_("id", volunteer_ids)
                    .execute()
                ).data or []
                for person in people:
                    full = " ".join(
                        part for part in (person.get("first_name"), person.get("last_name")) if part
                    ).strip()
                    names[person["id"]] = full or person.get("email") or "Volunteer"

            return [
                {
                    "id": row["id"],
                    "task_id": row["task_id"],
                    "tasks": row.get("tasks"),
                    "submitted_at": row.get("submitted_at"),
                    "volunteer": names.get(row["volunteer_id"], "Volunteer"),
                    "has_photo": bool(row.get("photo_path")),
                }
                for row in rows
            ]

        except Exception:
            logger.exception("Submitted deliveries lookup failed")
            return None

    def photo_url(self, admin_id, assignment_id):
        """
        Admin only. Returns a short-lived (5 minute) link to a delivery photo.
        Needs a Storage policy that lets admins read the task-photo bucket.
        """
        try:
            if not self.is_admin(admin_id):
                logger.warning("Photo link denied: admin access required.")
                return None

            row = (
                self.supabase.table("assignments")
                .select("photo_path")
                .eq("id", assignment_id)
                .single()
                .execute()
            )
            path = row.data.get("photo_path") if row.data else None
            if not path:
                return None

            signed = self.supabase.storage.from_("task-photo").create_signed_url(path, 300)
            return signed.get("signedURL") or signed.get("signedUrl")

        except Exception:
            logger.exception("Photo link failed")
            return None
    # ==== END ADDED ====
