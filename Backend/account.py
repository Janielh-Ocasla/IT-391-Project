import os
import logging  # ADDED (fix 5): replaces print() so errors go to the log, not raw stdout
from supabase import create_client, Client
from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger(__name__)  # ADDED (fix 5)


class Account:
    """
    Handles account creation, login, logout, reset password and update profile using Supabase 
    """

    def __init__(self):
        self.supabase: Client = create_client(
            os.environ.get("SUPABASE_URL"),
            os.environ.get("SUPABASE_PUBLISHABLE_KEY")
        )

    # CHANGED (cleanup): the old commented-out create_account() block was removed.
    # It is still in your git history if you ever need it.
    def create_account(self, email, password, first_name, last_name, phone):
        try:
            email = email.strip().lower()
            first_name = first_name.strip()
            last_name = last_name.strip()
            phone = (phone or "").strip()

            if not email or not password or not first_name or not last_name:
                return False

            # NOTE (security): role is NOT sent here on purpose. Your Supabase
            # profile-creation trigger must hard-code role = 'volunteer' and
            # must never read 'role' from the signup metadata.
            response = self.supabase.auth.sign_up({
                "email": email,
                "password": password,
                "options": {
                    "data": {
                        "first_name": first_name,
                        "last_name": last_name,
                        "phone": phone
                    }
                }
            })

            if response.user is None:
                logger.warning("Account registration was not accepted.")  # CHANGED (fix 5)
                return False

            logger.info("Registration request accepted.")  # CHANGED (fix 5)
            return True

        except Exception:
            logger.exception("Account creation failed")  # CHANGED (fix 5)
            return False

    def login(self, email, password):
        """
        Logs a user in and returns their role so the application knows which dashboard to show
        
        :param email: user's email address
        :param password: user's password
        :return: True, user's role and session if login is successful; False, None and None otherwise
        """
        try:
            # clean and normalize email
            email = email.strip().lower()
            # check login information with Supabase
            response = self.supabase.auth.sign_in_with_password({
                "email": email,
                "password": password
            })
            if response.user is None:
                logger.info("Login failed: invalid email or password")  # CHANGED (fix 5)
                return False, None, None

            # get the user's role from the profiles table
            profile = (
                self.supabase.table("profiles")
                .select("role")
                .eq("id", response.user.id)
                .single()
                .execute()
            )
            role = profile.data["role"]
            logger.info("Login successful")  # CHANGED (fix 5): no longer prints the role
            return True, role, response.session

        except Exception:
            logger.info("Login failed")  # CHANGED (fix 5): raw exception text no longer printed
            return False, None, None

    def logout(self):
        """
        Logs out the current user.

        :return: True if logout is successful, False otherwise
        """
        try:
            # end the current session
            self.supabase.auth.sign_out()
            logger.info("Logged out successfully.")  # CHANGED (fix 5)
            return True
        except Exception:
            logger.exception("Error during logout")  # CHANGED (fix 5)
            return False

    def reset_password(self, email):
        """
        sends a password reset link through email

        :param email: user's email address
        :return: password reset response if successful, None otherwise
        """
        try:
            response = self.supabase.auth.reset_password_for_email(email)
            return response
        except Exception:
            logger.exception("Password reset failed")  # CHANGED (fix 5)
            return None

    def update_profile(self, user_id, email=None, first_name=None, last_name=None, phone=None):
        """
        Updates the user's profile information.

        SECURITY NOTE: the Flask route only allows first_name, last_name and
        phone, so email (and role) can never be changed through the API. Keep it
        that way; changing email should require re-confirmation.

        :param user_id: ID of the user whose profile is being updated
        :param email: new email address
        :param first_name: new first name
        :param last_name: new last name
        :param phone: new phone number
        :return: updated profile information if successful, None otherwise
        """
        try:
            updates = {
                field: value
                for field, value in {
                    "email": email,
                    "first_name": first_name,
                    "last_name": last_name,
                    "phone": phone,
                }.items()
                if value is not None
            }
            if not updates:
                return None

            # Update email in Supabase Auth if provided
            if email:
                self.supabase.auth.update_user({"email": email})

            # Update profile fields in your database
            response = self.supabase.table("profiles").update(
                updates
            ).eq("id", user_id).execute()
            return response.data

        except Exception:
            logger.exception("Profile update failed")  # CHANGED (fix 5)
            return None
